import sharp from "sharp";

const [source, edge, quality] = process.argv.slice(2);
const pixels = Number(edge);
const output = await sharp(source)
  .resize({ width: pixels, height: pixels, fit: "inside", withoutEnlargement: true })
  .avif({ quality: Number(quality), chromaSubsampling: "4:4:4", effort: 5 })
  .toBuffer();

process.stdout.write(output);
