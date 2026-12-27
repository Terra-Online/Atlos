export const associationPath = '/.well-known/apple-app-site-association';

// Both hosts serve extensionless assets. Never relabel an HTML fallback as JSON.
export function associationResponse(request: Request, asset: Response): Response {
    if (asset.status !== 200 || asset.headers.get('content-type')?.includes('text/html'))
        return new Response(null, { status: 404 });
    return new Response(request.method === 'HEAD' ? null : asset.body, {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' },
    });
}
