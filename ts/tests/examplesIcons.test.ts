import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const examplesDir = join(process.cwd(), "examples");
const publicDir = join(examplesDir, "public");

function readPngDimensions(filePath: string): { width: number; height: number; colorType: number } {
  const buf = readFileSync(filePath);
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25],
  };
}

describe("examples favicon and PWA icon assets", () => {
  it("uses an Iris-style dark squircle SVG favicon", () => {
    const svg = readFileSync(join(publicDir, "favicon.svg"), "utf8");
    expect(svg).toContain('aria-label="Nostr Social Graph"');
    expect(svg).toContain('<rect width="512" height="512" rx="120" fill="#050507"/>');
    expect(svg).toContain('id="social-graph-mask"');
    expect(svg).toContain('id="social-graph-sweep"');
  });

  it("ships valid PNG icons for favicon, iOS touch icon, and PWA manifest", () => {
    expect(readPngDimensions(join(publicDir, "favicon.png"))).toEqual({
      width: 64,
      height: 64,
      colorType: 6, // RGBA
    });
    expect(readPngDimensions(join(publicDir, "icon-192.png"))).toEqual({
      width: 192,
      height: 192,
      colorType: 6, // RGBA
    });
    expect(readPngDimensions(join(publicDir, "icon-512.png"))).toEqual({
      width: 512,
      height: 512,
      colorType: 6, // RGBA
    });
    expect(readPngDimensions(join(publicDir, "apple-touch-icon.png"))).toEqual({
      width: 180,
      height: 180,
      colorType: 2, // opaque RGB
    });
    expect(readPngDimensions(join(publicDir, "icon-maskable-512.png"))).toEqual({
      width: 512,
      height: 512,
      colorType: 2, // opaque RGB
    });
  });

  it("wires manifest.webmanifest and index.html icon links consistently", () => {
    const manifest = JSON.parse(readFileSync(join(publicDir, "manifest.webmanifest"), "utf8"));
    expect(manifest.name).toBe("Nostr Social Graph");
    expect(manifest.display).toBe("standalone");
    expect(manifest.theme_color).toBe("#050507");
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: "icon-192.png", sizes: "192x192", purpose: "any" }),
        expect.objectContaining({ src: "icon-512.png", sizes: "512x512", purpose: "any" }),
        expect.objectContaining({ src: "icon-maskable-512.png", sizes: "512x512", purpose: "maskable" }),
        expect.objectContaining({ src: "favicon.svg", sizes: "any", type: "image/svg+xml" }),
      ])
    );

    const html = readFileSync(join(examplesDir, "index.html"), "utf8");
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('rel="icon" type="image/svg+xml" href="/favicon.svg"');
    expect(html).toContain('rel="icon" type="image/png" href="/favicon.png"');
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');
  });
});
