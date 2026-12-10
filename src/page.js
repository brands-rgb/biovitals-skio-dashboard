import PAGE from './page.html';

// The client ID is public (it's in every Shopify app page); the secret never reaches the browser.
export const renderPage = (env) => PAGE.replaceAll('__SHOPIFY_CLIENT_ID__', String(env.SHOPIFY_CLIENT_ID || '').replace(/[^A-Za-z0-9_-]/g, ''));
