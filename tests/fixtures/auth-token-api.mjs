// Stands in for Reddit's token endpoint in the --auth setup tests. AUTH_TOKEN_FIXTURE picks the answer.
globalThis.fetch = async () => {
  const mode = process.env.AUTH_TOKEN_FIXTURE;
  if (mode === 'network') throw new TypeError('fetch failed');
  if (mode === 'grant') {
    return Response.json({ access_token: 'offline-access-token', token_type: 'bearer', expires_in: 3600, scope: '*' });
  }
  return Response.json({ error: 'invalid_grant' }, { status: 401 });
};
