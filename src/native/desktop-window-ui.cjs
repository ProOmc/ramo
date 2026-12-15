'use strict';

// Center the advanced manager over the owning chat. Its bounds are clipped
// to the owning display's work area (including negative-coordinate displays).
function managerBounds(workArea, parentBounds) {
  const margin = Math.min(16, Math.floor(Math.min(workArea.width, workArea.height) / 10));
  const width = Math.min(940, workArea.width - 2 * margin);
  const height = Math.min(740, workArea.height - 2 * margin);
  const anchor = parentBounds || workArea;
  const keep = (value, start, ext, size) => Math.round(Math.max(start + margin, Math.min(start + ext - size - margin, value)));
  return { x: keep(anchor.x + (anchor.width - width) / 2, workArea.x, workArea.width, width),
    y: keep(anchor.y + (anchor.height - height) / 2, workArea.y, workArea.height, height),
    width, height, minWidth: Math.min(520, width), minHeight: Math.min(390, height) };
}

module.exports = { managerBounds };
