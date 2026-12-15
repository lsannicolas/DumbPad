const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const ASSETS_DIR = path.join(__dirname, '../public/Assets');
const SOURCE_SVG = path.join(ASSETS_DIR, 'dumbpad.svg');

// Render full-bleed PNGs (without the squircle clip-path) so iOS and Android apply their own icon masks cleanly.
const OUTPUTS = [
    { file: 'apple-touch-icon.png', size: 180 },
    { file: 'icon-192.png', size: 192 },
    { file: 'dumbpad.png', size: 512 },
];

async function convertToPng() {
    const svg = fs.readFileSync(SOURCE_SVG, 'utf8').replace(' clip-path="url(#tile)"', '');
    const svgBuffer = Buffer.from(svg, 'utf8');

    for (const { file, size } of OUTPUTS) {
        await sharp(svgBuffer, { density: 144 })
            .resize(size, size)
            .png()
            .toFile(path.join(ASSETS_DIR, file));

        console.log(`Generated ${file} (${size}x${size})`);
    }
}

convertToPng().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
