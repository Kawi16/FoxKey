const MULTI_TENANT = new Set([
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'netlify.app', 'herokuapp.com',
  'firebaseapp.com', 'web.app', 'appspot.com', 'blogspot.com', 'azurewebsites.net', 'azurestaticapps.net',
  'cloudfront.net', 'onrender.com', 'fly.dev', 'glitch.me', 'repl.co', 'replit.app', 'ngrok.io',
  'ngrok-free.app', 'ngrok.app', 'trycloudflare.com', 's3.amazonaws.com', 'amplifyapp.com',
  'duckdns.org', 'ddns.net', 'no-ip.org', 'myshopify.com', 'surge.sh', 'neocities.org',
]);
const CC_SLD = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'gob', 'or', 'ne', 'go', 'mil', 'nic', 'ltd', 'plc']);
const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[');

export const validRpId = (rpId, hostname) => {
  if (typeof rpId !== 'string' || rpId.length === 0 || rpId.length > 253) return false;
  const r = rpId.toLowerCase();
  if (r === hostname) return true;
  if (isIp(hostname) || isIp(r)) return false;
  if (!hostname.endsWith('.' + r)) return false;
  const labels = r.split('.');
  if (labels.length < 2 || labels.some((l) => !l)) return false; 
  if (MULTI_TENANT.has(r)) return false;
  if (labels.length === 2 && labels[1].length === 2 && CC_SLD.has(labels[0])) return false;
  return true;
};
