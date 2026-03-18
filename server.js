const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');

const app = express();
const PORT = 5000;

app.use(cors());
app.use(express.json());

// Keywords to detect pages
const PAGE_KEYWORDS = {
  terms: [
    'terms', 'terms and conditions', 'terms of service', 'terms of use',
    'tos', 'terms & conditions', 'legal'
  ],
  privacy: [
    'privacy', 'privacy policy', 'data policy', 'data protection',
    'cookie policy', 'privacy notice'
  ],
  about: [
    'about', 'about us', 'our story', 'who we are', 'company', 'mission'
  ],
  contact: [
    'contact', 'contact us', 'get in touch', 'reach us', 'support', 'help'
  ],
  home: [
    'home', 'index', 'main', 'start', 'welcome', '/'
  ]
};

function normalizeUrl(url) {
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = 'https://' + url;
  }
  return url.trim();
}

function extractBaseUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return url;
  }
}

function matchesKeywords(text, keywords) {
  const lower = text.toLowerCase();
  return keywords.some(kw => lower.includes(kw));
}

// Find links from the page that match a page type
function findMatchingLinks($, baseUrl, keywords) {
  const found = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const linkText = $(el).text().trim();
    const combined = (href + ' ' + linkText).toLowerCase();
    if (keywords.some(kw => combined.includes(kw))) {
      let fullUrl = href;
      if (href.startsWith('/')) {
        fullUrl = baseUrl + href;
      } else if (!href.startsWith('http')) {
        fullUrl = baseUrl + '/' + href;
      }
      found.push({ href: fullUrl, text: linkText });
    }
  });
  return found;
}

// Fetch a URL safely
async function fetchPage(url, timeout = 10000) {
  try {
    const resp = await axios.get(url, {
      timeout,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      maxRedirects: 5
    });
    return { success: true, data: resp.data, finalUrl: resp.request.res?.responseUrl || url, status: resp.status };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Check if page content is not blank/thin
function isPageNotBlank($) {
  const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
  return bodyText.length > 200;
}

// Extract copyright name from page
function extractCopyright($) {
  const bodyText = $('body').text();
  // Common copyright patterns
  const patterns = [
    /©\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Z][^\n.©,]{2,60})/i,
    /copyright\s*©?\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Z][^\n.©,]{2,60})/i,
    /&copy;\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Z][^\n.©,]{2,60})/i,
    /\(c\)\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Z][^\n.©,]{2,60})/i
  ];

  for (const pattern of patterns) {
    const match = bodyText.match(pattern);
    if (match && match[1]) {
      return match[1].trim().replace(/\s+/g, ' ').substring(0, 80);
    }
  }

  // Try HTML specifically (for encoded ©)
  const html = $.html();
  const htmlPatterns = [
    /&copy;\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Za-z][^<&\n]{2,60})/i,
    /&#169;\s*(?:\d{4}[-–]\d{4}|\d{4})?\s*([A-Za-z][^<&\n]{2,60})/i
  ];
  for (const pattern of htmlPatterns) {
    const match = html.match(pattern);
    if (match && match[1]) {
      return match[1].trim().replace(/\s+/g, ' ').substring(0, 80);
    }
  }

  return null;
}

// Check a specific page type
async function checkPage(type, baseUrl, $mainPage, mainHtml) {
  const keywords = PAGE_KEYWORDS[type];

  // Special case for home: the main page IS the home
  if (type === 'home') {
    const mainResult = await fetchPage(baseUrl);
    return {
      found: mainResult.success,
      notBlank: mainResult.success ? isPageNotBlank(cheerio.load(mainResult.data)) : false,
      url: baseUrl,
      error: mainResult.error || null
    };
  }

  // Find matching links in the main page
  const matchingLinks = findMatchingLinks($mainPage, baseUrl, keywords);

  if (matchingLinks.length === 0) {
    // Try common URL patterns
    const commonPaths = {
      terms: ['/terms', '/terms-and-conditions', '/terms-of-service', '/tos', '/legal/terms'],
      privacy: ['/privacy', '/privacy-policy', '/privacy-notice', '/legal/privacy'],
      about: ['/about', '/about-us', '/company', '/who-we-are'],
      contact: ['/contact', '/contact-us', '/support', '/help', '/get-in-touch']
    };

    const paths = commonPaths[type] || [];
    for (const path of paths) {
      const testUrl = baseUrl + path;
      const result = await fetchPage(testUrl, 7000);
      if (result.success) {
        const $ = cheerio.load(result.data);
        return {
          found: true,
          notBlank: isPageNotBlank($),
          url: testUrl,
          error: null
        };
      }
    }

    return { found: false, notBlank: false, url: null, error: 'Page not found in navigation or common paths' };
  }

  // Try the first matching link
  const link = matchingLinks[0];
  const result = await fetchPage(link.href, 8000);
  if (result.success) {
    const $ = cheerio.load(result.data);
    return {
      found: true,
      notBlank: isPageNotBlank($),
      url: link.href,
      error: null
    };
  }

  return { found: false, notBlank: false, url: link.href, error: result.error };
}

app.post('/api/check', async (req, res) => {
  let { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  url = normalizeUrl(url);

  // Check HTTPS
  const isHttps = url.startsWith('https://');

  // Fetch main page
  const mainResult = await fetchPage(url);
  if (!mainResult.success) {
    return res.status(200).json({
      url,
      isHttps,
      mainPageAccessible: false,
      error: mainResult.error,
      checks: {}
    });
  }

  const baseUrl = extractBaseUrl(url);
  const $main = cheerio.load(mainResult.data);

  // Extract copyright
  const copyrightName = extractCopyright($main);

  // Run all page checks in parallel
  const [termsResult, privacyResult, aboutResult, contactResult, homeResult] = await Promise.all([
    checkPage('terms', baseUrl, $main, mainResult.data),
    checkPage('privacy', baseUrl, $main, mainResult.data),
    checkPage('about', baseUrl, $main, mainResult.data),
    checkPage('contact', baseUrl, $main, mainResult.data),
    checkPage('home', baseUrl, $main, mainResult.data)
  ]);

  return res.status(200).json({
    url,
    isHttps,
    mainPageAccessible: true,
    copyrightName,
    checks: {
      home: homeResult,
      termsAndConditions: termsResult,
      privacyPolicy: privacyResult,
      aboutUs: aboutResult,
      contactUs: contactResult
    }
  });
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`Website Checker API running on http://localhost:${PORT}`);
});
