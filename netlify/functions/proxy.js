// netlify/functions/proxy.js
const axios = require('axios');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { URL } = require('url');

// Configure axios with better defaults for serverless
const axiosInstance = axios.create({
  timeout: 100000,
  maxContentLength: 10485760,
  maxBodyLength: 10485760,
  validateStatus: () => true
});

const createAgentIfNeeded = () => {
  const upstream = process.env.UPSTREAM_SOCKS5 || null;
  if (!upstream) return null;
  return new SocksProxyAgent(upstream);
};

const isAllowedHost = (hostname) => {
  const raw = process.env.ALLOWED_HOSTS || '';
  if (!raw) return true;
  const list = raw.split(',').map(s => s.trim()).filter(Boolean);
  return list.includes(hostname);
};

const agent = createAgentIfNeeded();

// دالة لتحويل روابط Proxy إلى روابط مباشرة
const convertProxyToDirect = (proxyUrl, baseDomain = 'https://prx8.vercel.app') => {
  try {
    if (!proxyUrl.includes('/api/proxy?url=')) {
      return proxyUrl;
    }
    const urlObj = new URL(proxyUrl, baseDomain);
    const originalUrl = urlObj.searchParams.get('url');
    if (originalUrl) {
      return decodeURIComponent(originalUrl);
    }
    return proxyUrl;
  } catch {
    return proxyUrl;
  }
};

const processHtmlContent = (html, baseDomain) => {
  let processedHtml = html;

  processedHtml = processedHtml.replace(/<link([^>]*?)href=(["'])(.*?)\2/gi, (match, attrs, quote, href) => {
    if (href) {
      const directUrl = convertProxyToDirect(href, baseDomain);
      return `<link${attrs}href=${quote}${directUrl}${quote}`;
    }
    return match;
  });

  processedHtml = processedHtml.replace(/<img([^>]*?)src=(["'])(.*?)\2/gi, (match, attrs, quote, src) => {
    if (src) {
      const directUrl = convertProxyToDirect(src, baseDomain);
      return `<img${attrs}src=${quote}${directUrl}${quote}`;
    }
    return match;
  });

  processedHtml = processedHtml.replace(/<script([^>]*?)src=(["'])(.*?)\2/gi, (match, attrs, quote, src) => {
    if (src) {
      const directUrl = convertProxyToDirect(src, baseDomain);
      return `<script${attrs}src=${quote}${directUrl}${quote}`;
    }
    return match;
  });

  processedHtml = processedHtml.replace(/srcset=(["'])(.*?)\1/gi, (match, quote, srcset) => {
    const newSrcset = srcset.split(',').map(part => {
      const trimmed = part.trim();
      const url = trimmed.split(/\s+/)[0];
      if (url) {
        const directUrl = convertProxyToDirect(url, baseDomain);
        return trimmed.replace(url, directUrl);
      }
      return trimmed;
    }).join(', ');
    return `srcset=${quote}${newSrcset}${quote}`;
  });

  processedHtml = processedHtml.replace(/<source([^>]*?)src=(["'])(.*?)\2/gi, (match, attrs, quote, src) => {
    if (src) {
      const directUrl = convertProxyToDirect(src, baseDomain);
      return `<source${attrs}src=${quote}${directUrl}${quote}`;
    }
    return match;
  });

  processedHtml = processedHtml.replace(/<link([^>]*?)rel=(["'])[^"']*icon[^"']*\2([^>]*?)href=(["'])(.*?)\4/gi, (match, attrs1, quote1, attrs2, quote2, href) => {
    if (href) {
      const directUrl = convertProxyToDirect(href, baseDomain);
      return `<link${attrs1}rel=${quote1}icon${quote1}${attrs2}href=${quote2}${directUrl}${quote2}`;
    }
    return match;
  });

  return processedHtml;
};

const processCssContent = (css, baseDomain) => {
  return css.replace(/url\((['"]?)(.*?)\1\)/gi, (match, quote, url) => {
    if (url && !url.startsWith('data:') && !url.startsWith('#') && !url.startsWith('blob:')) {
      const directUrl = convertProxyToDirect(url, baseDomain);
      return `url(${quote}${directUrl}${quote})`;
    }
    return match;
  });
};

// Netlify Function handler
module.exports.handler = async (event, context) => {
  // CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-KEY'
      },
      body: ''
    };
  }

  try {
    const headers = event.headers || {};
    const qs = event.queryStringParameters || {};
    const method = event.httpMethod || 'GET';

    const targetUrl = qs.url || headers['x-target-url'] || headers['X-Target-Url'];
    if (!targetUrl) {
      return {
        statusCode: 400,
        headers: { 'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*' },
        body: JSON.stringify({ error: 'Missing target URL (?url=)' })
      };
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return {
        statusCode: 400,
        headers: { 'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*' },
        body: JSON.stringify({ error: 'Invalid target URL' })
      };
    }

    if (!isAllowedHost(parsed.hostname)) {
      return {
        statusCode: 403,
        headers: { 'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*' },
        body: JSON.stringify({ error: 'Host not allowed by ALLOWED_HOSTS' })
      };
    }

    // Forward headers (remove hop-by-hop)
    const forwardHeaders = { ...headers };
    delete forwardHeaders.host;
    delete forwardHeaders['x-forwarded-for'];
    delete forwardHeaders['x-api-key'];
    delete forwardHeaders['content-length'];

    // Body handling: Netlify event.body is a string. If isBase64Encoded, decode.
    let bodyData = undefined;
    if (event.body && method !== 'GET' && method !== 'HEAD') {
      if (event.isBase64Encoded) {
        bodyData = Buffer.from(event.body, 'base64');
      } else {
        bodyData = event.body;
      }
    }

    const axiosOptions = {
      method: method,
      url: targetUrl,
      headers: forwardHeaders,
      data: bodyData,
      responseType: 'arraybuffer',
      timeout: 8000,
      httpAgent: agent,
      httpsAgent: agent,
      validateStatus: () => true
    };

    if (method === 'GET' || method === 'HEAD') {
      delete axiosOptions.data;
    }

    const response = await axiosInstance(axiosOptions);
    const contentType = response.headers['content-type'] || '';
    let responseData = response.data;

    // معالجة HTML
    if (contentType.includes('text/html')) {
      try {
        const htmlContent = Buffer.from(responseData).toString('utf8');
        const processedHtml = processHtmlContent(htmlContent, process.env.BASE_DOMAIN || 'https://prx8.vercel.app');
        responseData = Buffer.from(processedHtml, 'utf8');
        response.headers['content-length'] = Buffer.byteLength(responseData);
      } catch (htmlError) {
        console.error('Error processing HTML:', htmlError.message);
      }
    }

    // معالجة CSS
    if (contentType.includes('text/css')) {
      try {
        const cssContent = Buffer.from(responseData).toString('utf8');
        const processedCss = processCssContent(cssContent, process.env.BASE_DOMAIN || 'https://prx8.vercel.app');
        responseData = Buffer.from(processedCss, 'utf8');
        response.headers['content-length'] = Buffer.byteLength(responseData);
      } catch (cssError) {
        console.error('Error processing CSS:', cssError.message);
      }
    }

    // إعداد رؤوس الاستجابة (ما عدا hop-by-hop)
    const excludedHeaders = [
      'connection', 'keep-alive', 'proxy-authenticate',
      'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'
    ];

    const outHeaders = {};
    Object.entries(response.headers).forEach(([key, value]) => {
      const lowerKey = key.toLowerCase();
      if (!excludedHeaders.includes(lowerKey)) {
        outHeaders[key] = value;
      }
    });

    // إضافة CORS
    outHeaders['Access-Control-Allow-Origin'] = process.env.CORS_ORIGIN || '*';

    // إرجاع البيانات كـ base64 (لضمان التعامل مع الملفات الثنائية)
    const bodyBase64 = Buffer.from(responseData).toString('base64');

    return {
      statusCode: response.status || 200,
      headers: outHeaders,
      body: bodyBase64,
      isBase64Encoded: true
    };

  } catch (err) {
    console.error('Proxy error:', err && err.message ? err.message : err);
    const status = (err && err.response && err.response.status) ? err.response.status : 502;

    if (err.code === 'ECONNABORTED') {
      return {
        statusCode: 504,
        headers: { 'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*' },
        body: JSON.stringify({ error: 'Upstream request timeout' })
      };
    }

    return {
      statusCode: status,
      headers: { 'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*' },
      body: JSON.stringify({ error: 'Upstream request failed', detail: err && err.message ? err.message : String(err) })
    };
  }
};
