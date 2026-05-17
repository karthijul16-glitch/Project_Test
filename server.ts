import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import serverless from 'serverless-http';

dotenv.config();

const app = express();
app.use(express.json());

const PORT = 3000;
const GEOAPIFY_API_KEY = process.env.GEOAPIFY_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = new GoogleGenAI({
  apiKey: GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Category Mapping
const CATEGORY_MAP: Record<string, string[]> = {
  'Dentist': ['healthcare.dentist'],
  'Lawyer': ['service.financial.lawyer', 'office'],
  'Restaurant': ['catering.restaurant'],
  'Real Estate': ['service.real_estate'],
  'Gym/Fitness': ['leisure.sport.fitness', 'leisure.sport.gym'],
  'Plumber': ['service.construction.plumbing'],
  'HVAC': ['service.construction.heating_and_air_conditioning'],
  'Roofing': ['service.construction.roofing'],
  'Cleaners': ['service.cleaning'],
  'Auto Repair': ['service.vehicle.repair'],
};

// 1. Geocoding to Place ID
app.get('/api/geocode', async (req, res) => {
  const { city, state } = req.query;
  try {
    const url = `https://api.geoapify.com/v1/geocode/search?city=${city}&state=${state}&country=United States&format=json&apiKey=${GEOAPIFY_API_KEY}`;
    const response = await axios.get(url);
    if (response.data.results && response.data.results.length > 0) {
      res.json(response.data.results[0]);
    } else {
      res.status(404).json({ error: 'Location not found' });
    }
  } catch (err) {
    res.status(500).json({ error: 'Geocoding failed' });
  }
});

// 2. Discover Leads
app.get('/api/leads', async (req, res) => {
  const { city, state, placeId, niche, lon, lat } = req.query;
  const categories = CATEGORY_MAP[niche as string] || ['commercial.office'];
  const categoryStr = categories.join(',');

  try {
    // Attempt with place_id filter first
    let url = `https://api.geoapify.com/v2/places?categories=${categoryStr}&filter=place:${placeId}&limit=20&apiKey=${GEOAPIFY_API_KEY}`;
    let response = await axios.get(url);

    // Fallback to circle filter if no results
    if (!response.data.features || response.data.features.length === 0) {
      url = `https://api.geoapify.com/v2/places?categories=${categoryStr}&filter=circle:${lon},${lat},15000&limit=20&apiKey=${GEOAPIFY_API_KEY}`;
      response = await axios.get(url);
    }

    const leads = response.data.features
      .filter((f: any) => f.properties.website && f.properties.website.startsWith('http'))
      .map((f: any) => ({
        id: f.properties.place_id,
        name: f.properties.name || f.properties.address_line1,
        website: f.properties.website,
        address: f.properties.address_line2,
        city,
        state,
      }));

    res.json(leads);
  } catch (err) {
    res.status(500).json({ error: 'Lead search failed' });
  }
});

// 3. Contact Extraction & AI Audit
app.post('/api/process-lead', async (req, res) => {
  const { website, name } = req.body;
  if (!website) return res.status(400).json({ error: 'Website is required' });

  try {
    // A. Email Extraction
    const emails = await extractEmails(website);

    // B. AI Audit & Draft
    const screenshotUrl = `https://api.microlink.io/?url=${encodeURIComponent(website)}&screenshot=true&embed=screenshot.url`;
    
    // Download screenshot for Gemini
    const imgRes = await axios.get(screenshotUrl, { responseType: 'arraybuffer' });
    const base64Image = Buffer.from(imgRes.data).toString('base64');

    const auditPrompt = `
      Analyze this website screenshot for the business "${name}". 
      Perform a professional website audit focused on conversion and trust.
      
      Output a JSON object with:
      - score (0-100): overall performance.
      - findings: list of 3 specific technical/design gaps (e.g. "Hero section is cluttered", "No clear CTA").
      - insight: one deep observation about their brand or layout.
      - coldEmail: A hyper-personalized draft using the "Observation -> Insight -> Gap" framework.
        * Subject: 2-4 words, lowercase, specific (e.g. "your hero section layout").
        * Rule: No flattery. No "hope you're well". No "noticed your website".
        * Body: "I was looking at your site and the [Specific Detail] is [Problem]. Usually, this makes it harder for customers to [Action]. I recorded a 2-min video on how to fix this. Worth a look?\\n\\nAnimesh, ProspectPilot"
      
      JSON FORMAT ONLY.
    `;

    const modelResponse = await ai.models.generateContent({
      model: 'gemini-3-flash-preview',
      contents: {
        parts: [
          { inlineData: { mimeType: 'image/png', data: base64Image } },
          { text: auditPrompt }
        ]
      },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            score: { type: Type.NUMBER },
            findings: { type: Type.ARRAY, items: { type: Type.STRING } },
            insight: { type: Type.STRING },
            coldEmail: {
              type: Type.OBJECT,
              properties: {
                subject: { type: Type.STRING },
                body: { type: Type.STRING }
              }
            }
          }
        }
      }
    });

    const auditData = JSON.parse(modelResponse.text || '{}');

    res.json({
      emails,
      audit: auditData,
      screenshot: screenshotUrl
    });

  } catch (err: any) {
    console.error('Processing error:', err.message);
    res.status(500).json({ error: 'Failed to process lead: ' + err.message });
  }
});

async function extractEmails(baseUrl: string) {
  const candidatePaths = ['', '/contact', '/contact-us', '/about', '/about-us', '/team', '/locations'];
  const foundEmails = new Set<string>();

  for (const pathStr of candidatePaths) {
    try {
      const url = baseUrl.endsWith('/') ? `${baseUrl}${pathStr.slice(1)}` : `${baseUrl}${pathStr}`;
      const response = await axios.get(url, { 
        timeout: 8000, 
        validateStatus: (status) => status < 500,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      
      const $ = cheerio.load(response.data);
      const bodyText = $('body').text();
      const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
      const matches = bodyText.match(emailRegex);
      
      if (matches) {
        matches.forEach(email => {
          const lower = email.toLowerCase();
          // Junk Filtering
          if (!/noreply|sentry|wix|godaddy|@2x|\.png|\.jpg|\.jpeg|\.gif|\.svg|\.webp/.test(lower)) {
            foundEmails.add(lower);
          }
        });
      }
      if (foundEmails.size > 5) break; // Optimization
    } catch (err) {
      // Ignore 404s/timeouts on subpages
    }
  }

  // Heuristic Sorting
  return Array.from(foundEmails).sort((a, b) => {
    const isPersonal = (email: string) => email.includes('.');
    const isGeneric = (email: string) => /info|contact|hello|support|admin|office/.test(email);
    
    if (isPersonal(a) && !isPersonal(b)) return -1;
    if (!isPersonal(a) && isPersonal(b)) return 1;
    if (isGeneric(a) && !isGeneric(b)) return -1;
    if (!isGeneric(a) && isGeneric(b)) return 1;
    return 0;
  });
}

// Vite Middleware
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (process.env.AWS_EXECUTION_ENV) {
    // For serverless if ever deployed
  } else {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }
}

startServer();

export const handler = serverless(app);
