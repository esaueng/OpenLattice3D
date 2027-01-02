import { handleGlimpseUsage, handleGlimpseWorkspaceSession, type GlimpseEnv } from './glimpse';

export default {
  async fetch(request: Request, env: GlimpseEnv = {}, ctx?: Pick<ExecutionContext, 'waitUntil'>) {
    // Keep the Worker signature. No routes need background API counters.
    void ctx;
    const url = new URL(request.url);

    if (url.pathname === '/healthz') {
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } });
      }
      return new Response(
        request.method === 'HEAD' ? null : JSON.stringify({ status: 'ok', service: 'openlattice3d' }),
        { headers },
      );
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    // Preview and version URLs run with production settings, but must not count as production.
    const collecting = url.hostname.endsWith('.workers.dev') ? {} : env;
    if (url.pathname === '/api/glimpse/usage') return handleGlimpseUsage(request, collecting);
    if (url.pathname === '/api/glimpse/workspace-session') return handleGlimpseWorkspaceSession(request, collecting);
    // The app has no geometry API. Unknown paths are not API activity.
    return new Response('Not found', { status: 404 });
  },
};
