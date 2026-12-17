const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const createLoader = require('./load-module.cjs');

function loadSamplePng(relPath) {
  const fullPath = path.resolve(__dirname, '..', '..', relPath);
  return new Uint8Array(fs.readFileSync(fullPath));
}

function extractIdat(pngBytes) {
  const parts = [];
  let offset = 8;
  while (offset + 12 <= pngBytes.length) {
    const len =
      ((pngBytes[offset] << 24) |
        (pngBytes[offset + 1] << 16) |
        (pngBytes[offset + 2] << 8) |
        pngBytes[offset + 3]) >>>
      0;
    const type = String.fromCharCode(
      pngBytes[offset + 4],
      pngBytes[offset + 5],
      pngBytes[offset + 6],
      pngBytes[offset + 7],
    );
    if (type === 'IDAT') {
      parts.push(Buffer.from(pngBytes.subarray(offset + 8, offset + 8 + len)));
    }
    offset += 12 + len;
  }
  return Buffer.concat(parts);
}

test('upscalePngNearestNeighbor decodes real ROS map PNGs and replicates pixels without blur', () => {
  const load = createLoader();
  const { decodePng, upscalePngNearestNeighbor } = load('src/shared/maps/crispMapRaster.ts');

  for (const [samplePath, expectedW, expectedH] of [
    ['samples/maps/MAP-ONE-V024/map-preview.png', 75, 89],
    ['samples/maps/MAP-WHSIM-V018/map-preview.png', 107, 68],
  ]) {
    const rawBytes = loadSamplePng(samplePath);
    const decoded = decodePng(rawBytes);
    assert.ok(decoded, `expected ${samplePath} to decode`);
    assert.equal(decoded.width, expectedW);
    assert.equal(decoded.height, expectedH);
    assert.equal(decoded.colorType, 0);
    assert.equal(decoded.bpp, 1);

    const upscaled = upscalePngNearestNeighbor(rawBytes);
    assert.ok(upscaled, `expected ${samplePath} to upscale`);
    assert.ok(upscaled.scale >= 6 && upscaled.scale <= 10);
    assert.equal(upscaled.width, expectedW * upscaled.scale);
    assert.equal(upscaled.height, expectedH * upscaled.scale);
    assert.ok(upscaled.dataUri.startsWith('data:image/png;base64,'));

    // Verify Node's native zlib can inflate the generated PNG IDAT stream cleanly.
    const inflated = zlib.inflateSync(extractIdat(upscaled.bytes));
    assert.equal(inflated.length, upscaled.height * (1 + upscaled.width));

    // Verify round-trip decoding and exact pixel-block replication.
    const roundTrip = decodePng(upscaled.bytes);
    assert.ok(roundTrip);
    assert.equal(roundTrip.width, upscaled.width);
    assert.equal(roundTrip.height, upscaled.height);
    for (let y = 0; y < upscaled.height; y++) {
      const sy = Math.floor(y / upscaled.scale);
      for (let x = 0; x < upscaled.width; x++) {
        const sx = Math.floor(x / upscaled.scale);
        assert.equal(
          roundTrip.pixels[y * upscaled.width + x],
          decoded.pixels[sy * decoded.width + sx],
        );
      }
    }
  }
});

test('upscalePngNearestNeighbor remaps occupancy pixels for native dark mode without CSS filter', () => {
  const load = createLoader();
  const { decodePng, mapDarkRasterChannel, upscalePngNearestNeighbor } = load(
    'src/shared/maps/crispMapRaster.ts',
  );

  assert.equal(mapDarkRasterChannel(254), 27);
  assert.equal(mapDarkRasterChannel(205), 16);
  assert.equal(mapDarkRasterChannel(0), 136);

  const rawBytes = loadSamplePng('samples/maps/MAP-ONE-V024/map-preview.png');
  const lightDecoded = decodePng(rawBytes);
  const darkUpscaled = upscalePngNearestNeighbor(rawBytes, { dark: true });
  assert.ok(darkUpscaled);
  assert.ok(darkUpscaled.dataUri.startsWith('data:image/png;base64,'));

  const inflated = zlib.inflateSync(extractIdat(darkUpscaled.bytes));
  assert.equal(inflated.length, darkUpscaled.height * (1 + darkUpscaled.width));

  const roundTrip = decodePng(darkUpscaled.bytes);
  assert.ok(roundTrip);
  for (let y = 0; y < darkUpscaled.height; y++) {
    const sy = Math.floor(y / darkUpscaled.scale);
    for (let x = 0; x < darkUpscaled.width; x++) {
      const sx = Math.floor(x / darkUpscaled.scale);
      assert.equal(
        roundTrip.pixels[y * darkUpscaled.width + x],
        mapDarkRasterChannel(lightDecoded.pixels[sy * lightDecoded.width + sx]),
      );
    }
  }
});

test('upscalePngNearestNeighbor skips high-resolution maps and returns null on invalid bytes', () => {
  const load = createLoader();
  const { computeNearestScale, upscalePngNearestNeighbor } = load('src/shared/maps/crispMapRaster.ts');

  assert.equal(computeNearestScale(75, 89), 9);
  assert.equal(computeNearestScale(600, 400), 1);
  assert.equal(computeNearestScale(1200, 900), 1);
  assert.equal(upscalePngNearestNeighbor(new Uint8Array([1, 2, 3, 4])), null);
});

test('createSvgViewport preserves exact screen-space projection across zoom and pan', () => {
  const load = createLoader();
  const { createSvgViewport, FIT_CAMERA } = load('src/shared/maps/mapTransform.ts');

  const frame = { width: 390, height: 700 };
  const atFit = createSvgViewport(frame, FIT_CAMERA);
  assert.equal(atFit.left, 0);
  assert.equal(atFit.top, 0);
  assert.equal(atFit.width, 390);
  assert.equal(atFit.height, 700);
  assert.equal(atFit.viewBox, '0 0 390 700');

  const settled = { zoom: 3.5, x: -220, y: -410 };
  const zoomed = createSvgViewport(frame, settled);
  assert.ok(zoomed.left < 0 && zoomed.top < 0, 'includes overscan bleed while zoomed');
  const [vx, vy, vw, vh] = zoomed.viewBox.split(' ').map(Number);

  // Verify base point maps to identical screen coordinates under deltaSceneStyle.
  const basePoint = { x: 142.5, y: 268.25 };
  const live = { zoom: 4.2, x: -290, y: -530 };
  const ds = live.zoom / settled.zoom;
  const deltaTx = live.x - settled.x * ds;
  const deltaTy = live.y - settled.y * ds;

  const svgLocalX = ((basePoint.x - vx) / vw) * zoomed.width;
  const svgLocalY = ((basePoint.y - vy) / vh) * zoomed.height;
  const animX = svgLocalX + zoomed.left;
  const animY = svgLocalY + zoomed.top;
  const finalX = animX * ds + deltaTx;
  const finalY = animY * ds + deltaTy;

  assert.ok(Math.abs(finalX - (basePoint.x * live.zoom + live.x)) < 1e-6);
  assert.ok(Math.abs(finalY - (basePoint.y * live.zoom + live.y)) < 1e-6);
});
