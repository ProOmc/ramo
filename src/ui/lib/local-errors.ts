export function readableError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, '');
}

export function ollamaStartError(error: unknown, port: number): string {
  const text = readableError(error);
  if (/port number from 1 to 65535|valid Ollama port/i.test(text)) return 'Enter a port number from 1 to 65535.';
  if (/not installed|ENOENT|executable.*not found/i.test(text)) {
    return 'Ollama isn’t installed where Ramo looked. Open Ollama from the Windows Start menu, or use Get Ollama to install it, then check again.';
  }
  if (/EADDRINUSE|address.*in use/i.test(text)) {
    return 'Another app is using Ollama’s port (' + port + '). Open Ollama from the Windows Start menu, or choose its actual port and check again.';
  }
  return 'Ramo couldn’t start Ollama. Open Ollama from the Windows Start menu, then choose Check again. If you changed its port, make sure Ramo uses the same port.';
}
