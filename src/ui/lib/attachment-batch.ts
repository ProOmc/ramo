type Kind = 'images' | 'videos' | 'text';
type PickedFile = { name: string; type: string };

function attachmentKind(file: PickedFile): Kind | undefined {
  const mime = file.type.toLowerCase().split(';', 1)[0];
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name)) return 'videos';
  // SVG is source text. A file is classified once, so it cannot be processed
  // as both an image and a document or overwrite another attachment.
  if (mime === 'image/svg+xml' || /\.svg$/i.test(file.name)) return 'text';
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif)$/i.test(file.name)) return 'images';
  if (mime.startsWith('text/')
    || ['application/json', 'application/xml', 'application/x-yaml', 'application/yaml', 'application/javascript', 'application/ecmascript', 'application/sql'].includes(mime)
    || /\.(txt|md|markdown|json|jsonl|csv|tsv|log|xml|ya?ml|toml|ini|conf|cfg|html?|xhtml|css|less|scss|js|jsx|mjs|cjs|ts|tsx|py|rs|go|java|c|h|cc|cpp|hpp|hh|rb|php|sh|bash|zsh|ps1|psm1|sql|gradle|properties|env)$/i.test(file.name)) return 'text';
}

export function attachmentBatch(files: readonly PickedFile[]): Kind | 'mixed' | 'unsupported' {
  const kinds = new Set(files.map(attachmentKind));
  if (kinds.has(undefined) || !kinds.size) return 'unsupported';
  if (kinds.size > 1) return 'mixed';
  return kinds.values().next().value!;
}
