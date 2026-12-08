export function analyzePixels(pixels,width,height,threshold) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
      pixels.length !== width * height || !Number.isInteger(threshold) || threshold < 1 || threshold > 110) {
    throw new Error('无法分析图块或阈值无效');
  }
  const histogram = Array(16).fill(0);
  let sum = 0;
  for (const pixel of pixels) {
    histogram[pixel >> 4]++;
    sum += pixel;
  }
  const mean = sum / pixels.length;
  const rows = [];
  let flagged = 0;
  const stride = Math.max(8,Math.floor(height / 12));
  for (let start = 0; start < height; start += stride) {
    const end = Math.min(height,start + stride);
    let difference = 0;
    let extreme = 0;
    for (let y = start; y < end; y++) {
      for (let x = 0; x < width; x++) {
        const delta = Math.abs(pixels[y * width + x] - mean);
        difference += delta;
        if (delta >= threshold) extreme++;
      }
    }
    flagged += extreme;
    rows.push({
      start,end,extreme,
      averageDelta:Math.round(difference / ((end - start) * width) * 100) / 100,
    });
  }
  return {histogram,mean:Math.round(mean * 100) / 100,flagged,rows};
}
