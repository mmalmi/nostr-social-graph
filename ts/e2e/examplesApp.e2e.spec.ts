import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "examples", "dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bin": "application/octet-stream",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

function startDistServer(dir: string): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      let filePath = path.join(dir, urlPath === "/" ? "index.html" : urlPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(dir, "index.html");
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind local test server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test.describe("examples web app E2E", () => {
  let server: http.Server;
  let baseUrl: string;

  test.beforeAll(async () => {
    if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
      execSync("pnpm run examples", {
        cwd: path.resolve(__dirname, ".."),
        stdio: "inherit",
      });
    }
    const started = await startDistServer(DIST_DIR);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test("desktop 25k graph boots cleanly without worker storm, layout collapse, or broken spinner", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const counts = { extract: 0, start: 0, patch: 0, setOvermuted: 0 };
      const layoutSnapshots: Array<{ n: number; p50: number; p90: number; max: number; nan: number }> = [];
      (window as unknown as Record<string, unknown>).__e2eDiag = { counts, layoutSnapshots };
      const OrigWorker = window.Worker;
      window.Worker = function (url: string | URL, opts?: WorkerOptions) {
        const w = new OrigWorker(url, opts);
        const origPost = w.postMessage.bind(w);
        w.postMessage = ((data: { type?: string }, transfer?: Transferable[]) => {
          if (data?.type === "extractVisualSubgraph") counts.extract++;
          if (data?.type === "start") counts.start++;
          if (data?.type === "patch") counts.patch++;
          if (data?.type === "setIncludeOvermuted") counts.setOvermuted++;
          return transfer ? origPost(data, transfer) : origPost(data);
        }) as typeof w.postMessage;
        w.addEventListener("message", (ev: MessageEvent) => {
          const d = ev.data as { type?: string; positions?: Float32Array } | null;
          if (d?.type === "positions" && d.positions) {
            const p = d.positions;
            const rs: number[] = [];
            let nan = 0;
            for (let i = 0; i < p.length; i += 3) {
              const x = p[i];
              const y = p[i + 1];
              if (!Number.isFinite(x) || !Number.isFinite(y)) {
                nan++;
              } else if (i % 30 === 0) {
                rs.push(Math.hypot(x, y));
              }
            }
            rs.sort((a, b) => a - b);
            layoutSnapshots.push({
              n: p.length / 3,
              p50: rs[Math.floor(rs.length * 0.5)] ?? 0,
              p90: rs[Math.floor(rs.length * 0.9)] ?? 0,
              max: rs[rs.length - 1] ?? 0,
              nan,
            });
          }
        });
        return w;
      } as unknown as typeof Worker;
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /[1-9][0-9,]*\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph"),
      null,
      { timeout: 25_000 }
    );
    await page.waitForTimeout(3_000);

    const diag = await page.evaluate(() => {
      const d = (window as unknown as Record<string, unknown>).__e2eDiag as {
        counts: { extract: number; start: number; patch: number; setOvermuted: number };
        layoutSnapshots: Array<{ n: number; p50: number; p90: number; max: number; nan: number }>;
      };
      let hasSpinKeyframes = false;
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          for (const rule of Array.from(sheet.cssRules)) {
            if (rule instanceof CSSKeyframesRule && rule.name === "spin") {
              hasSpinKeyframes = true;
            }
          }
        } catch {
          // ignore cross-origin stylesheets
        }
      }
      return { ...d, hasSpinKeyframes };
    });

    expect(pageErrors).toEqual([]);
    expect(diag.hasSpinKeyframes).toBe(true);
    // Regression guard: live relay profile updates must NOT trigger an extract/patch loop
    expect(diag.counts.extract).toBeGreaterThanOrEqual(1);
    expect(diag.counts.extract).toBeLessThanOrEqual(3);
    expect(diag.counts.patch).toBeLessThanOrEqual(2);
    expect(diag.counts.setOvermuted).toBeLessThanOrEqual(2);
    // Regression guard: 25k layout must be spread out, not collapsed into a center singularity
    expect(diag.layoutSnapshots.length).toBeGreaterThanOrEqual(1);
    const lastLayout = diag.layoutSnapshots[diag.layoutSnapshots.length - 1];
    expect(lastLayout.n).toBeGreaterThanOrEqual(10_000);
    expect(lastLayout.nan).toBe(0);
    expect(lastLayout.p50).toBeGreaterThan(200);
    expect(lastLayout.max).toBeGreaterThan(500);

    await context.close();
  });

  test("live layoutVersion update arriving before initial positions does not collapse 25k graph into a tiny ring", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const trace: Array<{
        dir: string;
        type: string;
        runId?: number;
        seedNonZero?: number;
        n?: number;
        p50?: number;
        p90?: number;
        max?: number;
        nan?: number;
        delayed?: boolean;
      }> = [];
      let graphWorkerRef: Worker | null = null;
      let rootFollowTags: string[][] = [];
      let injectedUpdate = false;
      (window as unknown as Record<string, unknown>).__raceDiag = { trace };

      const OrigWorker = window.Worker;
      window.Worker = function (url: string | URL, opts?: WorkerOptions) {
        const w = new OrigWorker(url, opts);
        const urlStr = String(url);
        const isLayout = urlStr.includes("layout");
        if (!isLayout && !graphWorkerRef) {
          graphWorkerRef = w;
          // Capture the root's direct follows from the first visual subgraph extraction
          // so our synthetic live kind-3 update keeps the full 25k graph while changing follows.
          w.addEventListener("message", (ev: MessageEvent) => {
            const msg = ev.data as {
              ok?: boolean;
              result?: { pubKeys?: string[]; distances?: Uint8Array };
            } | null;
            if (
              rootFollowTags.length === 0 &&
              msg?.ok &&
              msg.result?.pubKeys &&
              msg.result?.distances
            ) {
              const tags: string[][] = [];
              const { pubKeys, distances } = msg.result;
              for (let i = 0; i < pubKeys.length; i++) {
                if (distances[i] === 1) tags.push(["p", pubKeys[i]]);
              }
              if (tags.length > 10) {
                rootFollowTags = tags;
              }
            }
          });
        }
        const origPost = w.postMessage.bind(w);
        w.postMessage = ((data: Record<string, unknown>, transfer?: Transferable[]) => {
          if (isLayout && typeof data?.type === "string") {
            const entry: (typeof trace)[number] = {
              dir: "to",
              type: data.type,
              runId: typeof data.runId === "number" ? data.runId : undefined,
            };
            if (data.type === "patch" && data.seedPositions instanceof Float32Array) {
              let nz = 0;
              for (let i = 0; i < data.seedPositions.length; i += 3) {
                if (data.seedPositions[i] !== 0 || data.seedPositions[i + 1] !== 0) nz++;
              }
              entry.seedNonZero = nz;
              entry.n = typeof data.nodeCount === "number" ? data.nodeCount : undefined;
            }
            trace.push(entry);
          }
          return transfer ? origPost(data, transfer) : origPost(data);
        }) as typeof w.postMessage;

        if (isLayout) {
          let userHandler: ((ev: MessageEvent) => void) | null = null;
          Object.defineProperty(w, "onmessage", {
            get() {
              return userHandler;
            },
            set(fn: ((ev: MessageEvent) => void) | null) {
              userHandler = fn;
              w.addEventListener("message", (ev: MessageEvent) => {
                const d = ev.data as {
                  type?: string;
                  runId?: number;
                  positions?: Float32Array;
                } | null;
                if (d?.type === "clusters") {
                  trace.push({ dir: "from", type: "clusters", runId: d.runId });
                  userHandler?.(ev);
                  // Immediately trigger a real graphWorker layoutVersion bump (simulating a
                  // live root kind-3 relay update arriving after clusters but before positions).
                  if (d.runId === 1 && !injectedUpdate && graphWorkerRef && rootFollowTags.length > 10) {
                    injectedUpdate = true;
                    const updatedTags = [
                      ...rootFollowTags.slice(1),
                      ["p", "ab".repeat(32)],
                      ["p", "cd".repeat(32)],
                    ];
                    graphWorkerRef.postMessage({
                      id: 999_999,
                      type: "applyEvents",
                      refreshLayout: true,
                      events: [
                        {
                          kind: 3,
                          pubkey: "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0",
                          created_at: Math.floor(Date.now() / 1000) + 3600,
                          tags: updatedTags,
                        },
                      ],
                    });
                  }
                  return;
                }
                if (d?.type === "positions" && d.positions) {
                  const p = d.positions;
                  const rs: number[] = [];
                  let nan = 0;
                  for (let i = 0; i < p.length; i += 3) {
                    const x = p[i];
                    const y = p[i + 1];
                    if (!Number.isFinite(x) || !Number.isFinite(y)) {
                      nan++;
                    } else {
                      rs.push(Math.hypot(x, y));
                    }
                  }
                  rs.sort((a, b) => a - b);
                  const stats = {
                    dir: "from",
                    type: "positions",
                    runId: d.runId,
                    n: p.length / 3,
                    p50: rs[Math.floor(rs.length * 0.5)] ?? 0,
                    p90: rs[Math.floor(rs.length * 0.9)] ?? 0,
                    max: rs[rs.length - 1] ?? 0,
                    nan,
                  };
                  if (d.runId === 1) {
                    trace.push({ ...stats, delayed: true });
                    setTimeout(() => userHandler?.(ev), 2_000);
                    return;
                  }
                  trace.push(stats);
                  userHandler?.(ev);
                  return;
                }
                userHandler?.(ev);
              });
            },
          });
        }
        return w;
      } as unknown as typeof Worker;
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /[1-9][0-9,]*\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph"),
      null,
      { timeout: 25_000 }
    );
    await page.waitForTimeout(1_000);

    const raceDiag = await page.evaluate(
      () =>
        (window as unknown as Record<string, { trace: Array<Record<string, unknown>> }>).__raceDiag
    );

    expect(pageErrors).toEqual([]);
    const starts = raceDiag.trace.filter((e) => e.dir === "to" && e.type === "start");
    expect(starts.length).toBeGreaterThanOrEqual(2);
    const zeroSeedPatches = raceDiag.trace.filter(
      (e) => e.type === "patch" && typeof e.seedNonZero === "number" && e.seedNonZero < 1000
    );
    expect(zeroSeedPatches).toEqual([]);

    const deliveredPositions = raceDiag.trace.filter(
      (e) => e.type === "positions" && e.delayed !== true
    );
    expect(deliveredPositions.length).toBeGreaterThanOrEqual(1);
    const finalPos = deliveredPositions[deliveredPositions.length - 1] as {
      n: number;
      p50: number;
      p90: number;
      max: number;
      nan: number;
    };
    expect(finalPos.n).toBeGreaterThanOrEqual(20_000);
    expect(finalPos.nan).toBe(0);
    // If collapsed into the ~115-radius ring, p50 would be ~111 and p90 ~118; healthy 10-cluster
    // 25k layout spreads cleanly past p50 > 500 and p90 > 800.
    expect(finalPos.p50).toBeGreaterThan(500);
    expect(finalPos.p90).toBeGreaterThan(800);
    expect(finalPos.max).toBeGreaterThan(1_000);

    await context.close();
  });

  test("desktop 100k node limit with signed-in 0-follow account settles without freezing on Building subgraph", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      localStorage.setItem(
        "iris.graph.settings.v1",
        JSON.stringify({
          graphNodeLimit: 100000,
          graphMaxDistance: 4,
          graphColorMode: "clusters",
        })
      );
      const zeroFollowPk = "11".repeat(32);
      localStorage.setItem(
        "iris.graph.accounts.v1",
        JSON.stringify([
          {
            pubkey: zeroFollowPk,
            npub: "npub1zyx3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3x3xsp00000",
            method: "readonly",
            name: "test-zero-follow",
            addedAt: Date.now(),
          },
        ])
      );
      localStorage.setItem("iris.graph.activeAccount.v1", zeroFollowPk);
      const counts = { extract: 0, setOvermuted: 0 };
      (window as unknown as Record<string, unknown>).__e2e100k = counts;
      const OrigWorker = window.Worker;
      window.Worker = function (url: string | URL, opts?: WorkerOptions) {
        const w = new OrigWorker(url, opts);
        const origPost = w.postMessage.bind(w);
        w.postMessage = ((data: { type?: string }, transfer?: Transferable[]) => {
          if (data?.type === "extractVisualSubgraph") counts.extract++;
          if (data?.type === "setIncludeOvermuted") counts.setOvermuted++;
          return transfer ? origPost(data, transfer) : origPost(data);
        }) as typeof w.postMessage;
        return w;
      } as unknown as typeof Worker;
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /100,000\s+stars|[5-9][0-9],\d{3}\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph"),
      null,
      { timeout: 30_000 }
    );
    await page.waitForTimeout(2_000);

    const counts = await page.evaluate(
      () => (window as unknown as Record<string, { extract: number; setOvermuted: number }>).__e2e100k
    );
    expect(pageErrors).toEqual([]);
    expect(counts.extract).toBeGreaterThanOrEqual(1);
    expect(counts.extract).toBeLessThanOrEqual(3);
    expect(counts.setOvermuted).toBeLessThanOrEqual(2);

    await context.close();
  });

  test("core profile, search, modal, menu, and mobile sheet flows work without errors", async ({
    browser,
  }) => {
    // Desktop interactive flows
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await desktopCtx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => /[1-9][0-9,]*\s+stars/.test(document.body.innerText || ""),
      null,
      { timeout: 25_000 }
    );

    // Viewing-as root ProfileCard shows Graph by follow distance + More degrees + Shuffle
    await page.click('[data-testid="topbar-viewing-as-toggle"]');
    await expect(page.locator('[data-testid="profile-distance-section"]')).toBeVisible();
    await expect(page.locator('[data-testid="profile-shuffle-btn"]')).toBeVisible();
    const moreBtn = page.locator('[data-testid="profile-more-degrees-toggle"]');
    if ((await moreBtn.count()) > 0) {
      await moreBtn.click();
    }
    await page.click('[data-testid="profile-shuffle-btn"]');

    // Tip modal opens with "Message (optional)" and Escape closes only the modal
    await page.click('[data-testid="profile-tip-btn"]');
    await expect(page.locator('[data-testid="zap-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="zap-modal-comment"]')).toHaveAttribute(
      "placeholder",
      "Message (optional)"
    );
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-testid="zap-modal"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="profile-sticky-header"]')).toBeVisible();

    // Navigating to a 2nd profile pushes cardStack and Back restores root ProfileCard
    await page
      .locator('[data-card-active="true"] [data-testid="profile-distance-1-strip"] a')
      .first()
      .click();
    await expect(
      page.locator('[data-card-active="true"] [data-testid="card-back-btn"]')
    ).toBeVisible();
    await page.click('[data-card-active="true"] [data-testid="card-back-btn"]');
    await expect(
      page.locator('[data-card-active="true"] [data-testid="profile-distance-section"]')
    ).toBeVisible();

    // SearchBox returns profile matches
    const searchInput = page.locator('input[placeholder*="Search"]');
    await searchInput.fill("sirius");
    await expect(page.locator("ul li").first()).toBeVisible({ timeout: 5_000 });
    await searchInput.press("Escape");

    // SignInModal opens cleanly and prompt links switch modes like the buttons below
    await page.click('[data-testid="topbar-sign-in"]');
    const signInDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await expect(signInDialog.locator("h2")).toHaveText("Join the party");
    await signInDialog.getByRole("button", { name: "Already have a profile?" }).click();
    await expect(signInDialog.locator("h2")).toHaveText("Sign in");
    await signInDialog.getByRole("button", { name: "Don't have a profile?" }).click();
    await expect(signInDialog.locator("h2")).toHaveText("Join the party");
    await page.keyboard.press("Escape");

    // Side menu & all 5 subpages
    await page.click('[data-testid="topbar-menu-btn"]');
    for (const item of ["account", "network", "graph", "data", "about"]) {
      await page.click(`[data-testid="menu-item-${item}"]`);
      await expect(page.locator('[data-testid="menu-back"]')).toBeVisible();
      if (item === "about") {
        const gitIrisLink = page.locator('[data-testid="about-link-git-iris"]');
        await expect(gitIrisLink).toHaveAttribute(
          "href",
          "https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/nostr-social-graph"
        );
        await expect(gitIrisLink).toContainText("nostr-social-graph source code");
        await expect(gitIrisLink).toContainText("Decentralized git · git.iris.to");
      }
      await page.click('[data-testid="menu-back"]');
    }

    await desktopCtx.close();

    // Mobile bottom sheet flow
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const mPage = await mobileCtx.newPage();
    mPage.on("pageerror", (err) => pageErrors.push(err.message));

    await mPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await mPage.waitForFunction(
      () => /[1-9][0-9,]*\s+stars/.test(document.body.innerText || ""),
      null,
      { timeout: 25_000 }
    );
    await expect(mPage.locator('[data-testid="live-widget-toggle"]')).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    await mPage.click('[data-testid="topbar-viewing-as-toggle"]');
    await expect(mPage.locator("aside[data-sheet-detent]")).toHaveAttribute(
      "data-sheet-detent",
      "half"
    );
    await mPage.click('aside [data-sheet-handle="true"]');
    await expect(mPage.locator("aside[data-sheet-detent]")).toHaveAttribute(
      "data-sheet-detent",
      "full"
    );

    await mobileCtx.close();
    expect(pageErrors).toEqual([]);
  });

  test("profile switch has zero placeholder/avatar flicker, Following is shuffled, and degree inf-scroll never stalls", async ({
    browser,
  }) => {
    const pageErrors: string[] = [];

    // 1. Verify "Following" (degree 1) strip starts shuffled (differs across fresh sessions)
    async function firstFollowingOrder(): Promise<string[]> {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p = await ctx.newPage();
      p.on("pageerror", (err) => pageErrors.push(err.message));
      await p.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await p.waitForFunction(
        () => /[1-9][0-9,]*\s+stars/.test(document.body.innerText || ""),
        null,
        { timeout: 25_000 }
      );
      await p.click('[data-testid="topbar-viewing-as-toggle"]');
      await p.waitForSelector('[data-testid="profile-distance-1-strip"] a');
      const hrefs = await p
        .locator('[data-testid="profile-distance-1-strip"] a')
        .evaluateAll((els) => els.slice(0, 8).map((a) => a.getAttribute("href") || ""));
      await ctx.close();
      return hrefs;
    }

    const orderA = await firstFollowingOrder();
    const orderB = await firstFollowingOrder();
    expect(orderA.length).toBeGreaterThanOrEqual(4);
    expect(orderA).not.toEqual(orderB);

    // 2. Verify zero placeholder-name / avatar-button remount flicker when selecting a profile from a strip
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => /[1-9][0-9,]*\s+stars/.test(document.body.innerText || ""),
      null,
      { timeout: 25_000 }
    );
    await page.click('[data-testid="topbar-viewing-as-toggle"]');
    await page.waitForSelector('[data-card-active="true"] [data-testid="profile-distance-1-strip"] a');
    await page.waitForTimeout(1_000);

    // Pick a strip user whose name is non-placeholder (known from strip data)
    const targetIdx = await page
      .locator('[data-card-active="true"] [data-testid="profile-distance-1-strip"] a')
      .evaluateAll((els) => {
        const loaded = els.findIndex((a) =>
          Array.from(a.querySelectorAll("img")).some(
            (i) => i.src.includes("imgproxy.iris.to") && i.complete && i.naturalWidth > 0
          )
        );
        return loaded >= 0 ? loaded : 0;
      });
    const expectedHref = await page
      .locator('[data-card-active="true"] [data-testid="profile-distance-1-strip"] a')
      .nth(targetIdx)
      .getAttribute("href");

    await page.evaluate(() => {
      const transitions: Array<{
        routeKey: string;
        name: string;
        isPlaceholder: boolean;
        hasBtn: boolean;
        realImgComplete: boolean;
        realImgOpacity0: boolean;
      }> = [];
      (window as unknown as Record<string, unknown>).__switchTrace = transitions;
      const snap = () => {
        const card = document.querySelector('[data-card-active="true"]');
        if (!card) return;
        const hdr = card.querySelector('[data-testid="profile-sticky-header"]');
        const nameEl = hdr?.querySelector('span[class*="font-"]');
        const imgs = Array.from(hdr?.querySelectorAll("img") || []);
        const realImg = imgs.find((i) => i.src.includes("imgproxy.iris.to"));
        const entry = {
          routeKey: card.getAttribute("data-card-route-key") || "",
          name: nameEl?.textContent?.trim() || "",
          isPlaceholder: Boolean(nameEl?.className.includes("italic")),
          hasBtn: Boolean(hdr?.querySelector('[data-testid="profile-avatar-button"]')),
          realImgComplete: Boolean(realImg?.complete && realImg.naturalWidth > 0),
          realImgOpacity0: Boolean(realImg?.className.includes("opacity-0")),
        };
        const prev = transitions[transitions.length - 1];
        if (!prev || JSON.stringify(prev) !== JSON.stringify(entry)) {
          transitions.push(entry);
        }
      };
      const obs = new MutationObserver(snap);
      (window as unknown as Record<string, unknown>).__switchObs = obs;
      obs.observe(document.querySelector("aside")!, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      snap();
    });

    await page
      .locator('[data-card-active="true"] [data-testid="profile-distance-1-strip"] a')
      .nth(targetIdx)
      .click();
    await page.waitForTimeout(400);

    const trace = await page.evaluate(() => {
      ((window as unknown as Record<string, MutationObserver>).__switchObs)?.disconnect();
      return (window as unknown as Record<string, Array<{
        routeKey: string;
        name: string;
        isPlaceholder: boolean;
        hasBtn: boolean;
        realImgComplete: boolean;
        realImgOpacity0: boolean;
      }>>).__switchTrace;
    });

    const newCardFrames = trace.filter((t) => t.routeKey !== trace[0]?.routeKey);
    expect(newCardFrames.length).toBeGreaterThanOrEqual(1);
    expect(page.url()).toContain(expectedHref || "");
    // Frame 0 on the new profile must never flash a placeholder coolName
    expect(newCardFrames.every((f) => !f.isPlaceholder)).toBe(true);

    // 3. Go back to root, expand More degrees, and verify highest-degree horizontal inf-scroll never stalls or resets
    await page.click('[data-card-active="true"] [data-testid="card-back-btn"]');
    await expect(page.locator('[data-testid="profile-distance-section"]')).toBeVisible();
    const moreBtn = page.locator('[data-testid="profile-more-degrees-toggle"]');
    if ((await moreBtn.count()) > 0) {
      await moreBtn.click();
    }
    const highestStrip = page.locator('[data-testid^="profile-distance-"][data-testid$="-strip"]').last();
    await expect(highestStrip.locator("a").first()).toBeVisible({ timeout: 10_000 });

    let prevCount = 0;
    let resets = 0;
    for (let step = 0; step < 8; step++) {
      await highestStrip.evaluate((el) => {
        const scroller = el.querySelector(".overflow-x-auto");
        if (scroller) scroller.scrollLeft = scroller.scrollWidth;
      });
      await page.waitForTimeout(200);
      const count = await highestStrip.locator("a").count();
      if (count < prevCount) resets++;
      prevCount = count;
    }
    expect(resets).toBe(0);
    expect(prevCount).toBeGreaterThanOrEqual(120);
    expect(await highestStrip.locator(".loading-spinner").count()).toBe(0);

    await ctx.close();
    expect(pageErrors).toEqual([]);
  });

  test("prevents mobile header backdrop flicker and profile card load shifts/skeleton flash", async ({
    browser,
  }) => {
    const pageErrors: string[] = [];
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    });
    const page = await ctx.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const diag = {
        headerMutations: 0,
        layoutShifts: [] as Array<{ value: number }>,
      };
      (window as unknown as Record<string, unknown>).__antiFlickerDiag = diag;
      try {
        const po = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<
            PerformanceEntry & { hadRecentInput?: boolean; value?: number }
          >) {
            if (!entry.hadRecentInput && typeof entry.value === "number") {
              diag.layoutShifts.push({ value: entry.value });
            }
          }
        });
        po.observe({ type: "layout-shift", buffered: true });
      } catch {
        // Ignore if PerformanceObserver layout-shift is unavailable.
      }
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /[1-9][0-9,]*\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph") &&
        Boolean(document.querySelector('[data-testid="topbar-viewing-as-toggle"]')) &&
        /Search\s+\d+k?\s+profiles/i.test(
          document.querySelector('input[placeholder]')?.getAttribute("placeholder") || ""
        ),
      null,
      { timeout: 25_000 }
    );
    await page.waitForTimeout(1_000);

    // 1. Header buttons must avoid backdrop-filter over live WebGL / mask-image scrollers,
    //    isolate the top bar on its own compositor layer, and avoid idle DOM churn.
    const headerState = await page.evaluate(() => {
      const chips = document.querySelector('[data-testid="graph-control-chips"]');
      const topBar = chips?.closest(".z-40");
      const topBarCs = topBar ? getComputedStyle(topBar) : null;
      const buttons = Array.from(topBar?.querySelectorAll("button") || []).map((btn) => ({
        testid: btn.getAttribute("data-testid"),
        backdropFilter: getComputedStyle(btn).backdropFilter,
      }));
      if (topBar) {
        const diag = (window as unknown as Record<string, { headerMutations: number }>)
          .__antiFlickerDiag;
        const mo = new MutationObserver((records) => {
          for (const r of records) {
            // Ignore late external avatar img decode fade-in inside topbar-viewing-as-toggle.
            if (r.target instanceof HTMLImageElement && r.attributeName === "class") continue;
            diag.headerMutations += 1;
          }
        });
        mo.observe(topBar, {
          attributes: true,
          childList: true,
          subtree: true,
          characterData: true,
        });
        (window as unknown as Record<string, unknown>).__headerAntiFlickerMo = mo;
      }
      return {
        hasTopBar: Boolean(topBar),
        willChange: topBarCs?.willChange || "",
        transform: topBarCs?.transform || "",
        buttons,
      };
    });

    expect(headerState.hasTopBar).toBe(true);
    expect(headerState.willChange).toContain("transform");
    expect(headerState.transform).not.toBe("none");
    expect(headerState.buttons.length).toBeGreaterThanOrEqual(6);
    expect(headerState.buttons.every((b) => b.backdropFilter === "none")).toBe(true);

    await page.waitForTimeout(3_000);
    const idleResult = await page.evaluate(() => {
      (
        (window as unknown as Record<string, MutationObserver>).__headerAntiFlickerMo
      )?.disconnect();
      const diag = (
        window as unknown as Record<
          string,
          { headerMutations: number; layoutShifts: Array<{ value: number }> }
        >
      ).__antiFlickerDiag;
      return {
        headerMutations: diag.headerMutations,
        shiftsBeforeProfile: diag.layoutShifts.length,
      };
    });
    expect(idleResult.headerMutations).toBe(0);

    // 2. Root ProfileCard must open directly with distance strips (never flashing Following strip)
    //    and keep delayed-loading skeletons invisible during fast loads.
    await page.evaluate(() => {
      const frames: Array<{
        hasDistanceSection: boolean;
        hasFollowingStrip: boolean;
        distBadge: string | null;
        visibleSkeletons: number;
      }> = [];
      (window as unknown as Record<string, unknown>).__rootFrames = frames;
      const snap = () => {
        const card = document.querySelector('aside [data-card-active="true"]');
        if (!card) return;
        const visibleSkeletons = Array.from(
          card.querySelectorAll(".skeleton, .animate-pulse")
        ).filter((el) => {
          const wrapper = el.closest(".delayed-loading") || el;
          return Number(getComputedStyle(wrapper).opacity) > 0.05;
        }).length;
        const entry = {
          hasDistanceSection: Boolean(card.querySelector('[data-testid="profile-distance-section"]')),
          hasFollowingStrip: Boolean(card.querySelector('[data-testid="profile-following-strip"]')),
          distBadge:
            card.querySelector('[data-testid="profile-distance-badge"]')?.textContent?.trim() ||
            null,
          visibleSkeletons,
        };
        const prev = frames[frames.length - 1];
        if (!prev || JSON.stringify(prev) !== JSON.stringify(entry)) {
          frames.push(entry);
        }
      };
      const mo = new MutationObserver(snap);
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      (window as unknown as Record<string, unknown>).__rootMo = mo;
    });

    await page.click('[data-testid="topbar-viewing-as-toggle"]');
    await page.waitForSelector('[data-card-active="true"] [data-testid="profile-distance-2-strip"] a');
    await page.waitForTimeout(800);

    const rootResult = await page.evaluate(() => {
      ((window as unknown as Record<string, MutationObserver>).__rootMo)?.disconnect();
      const aside = document.querySelector("aside");
      return {
        frames: (
          window as unknown as Record<
            string,
            Array<{
              hasDistanceSection: boolean;
              hasFollowingStrip: boolean;
              distBadge: string | null;
              visibleSkeletons: number;
            }>
          >
        ).__rootFrames,
        asideBackdropFilter: aside ? getComputedStyle(aside).backdropFilter : "",
      };
    });

    expect(rootResult.asideBackdropFilter).toBe("none");
    expect(rootResult.frames.length).toBeGreaterThanOrEqual(1);
    expect(rootResult.frames.every((f) => f.hasDistanceSection && !f.hasFollowingStrip)).toBe(true);
    expect(rootResult.frames.every((f) => Boolean(f.distBadge))).toBe(true);
    expect(rootResult.frames.every((f) => f.visibleSkeletons === 0)).toBe(true);

    // 3. Opening a cold (unprefetched) ProfileCard must keep Tip/Share/Copy and Posts anchored
    //    without vertical shifts or visible skeleton flash.
    await page.evaluate(() => {
      const frames: Array<{
        routeKey: string;
        distBadge: string | null;
        tipTop: number | null;
        postsTop: number | null;
        visibleSkeletons: number;
      }> = [];
      (window as unknown as Record<string, unknown>).__coldFrames = frames;
      const snap = () => {
        const card = document.querySelector('aside [data-card-active="true"]');
        if (!card) return;
        const tipBtn = card.querySelector('[data-testid="profile-tip-btn"]');
        const posts = card.querySelector('[data-testid="profile-posts-section"]');
        const visibleSkeletons = Array.from(
          card.querySelectorAll(".skeleton, .animate-pulse")
        ).filter((el) => {
          const wrapper = el.closest(".delayed-loading") || el;
          return Number(getComputedStyle(wrapper).opacity) > 0.05;
        }).length;
        const entry = {
          routeKey: card.getAttribute("data-card-route-key") || "",
          distBadge:
            card.querySelector('[data-testid="profile-distance-badge"]')?.textContent?.trim() ||
            null,
          tipTop: tipBtn ? Math.round(tipBtn.getBoundingClientRect().top) : null,
          postsTop: posts ? Math.round(posts.getBoundingClientRect().top) : null,
          visibleSkeletons,
        };
        const prev = frames[frames.length - 1];
        if (!prev || JSON.stringify(prev) !== JSON.stringify(entry)) {
          frames.push(entry);
        }
      };
      const mo = new MutationObserver(snap);
      mo.observe(document.querySelector("aside")!, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      (window as unknown as Record<string, unknown>).__coldMo = mo;
      snap();
    });

    await page
      .locator('[data-card-active="true"] [data-testid="profile-distance-2-strip"] a')
      .nth(2)
      .dispatchEvent("click");
    await page.waitForSelector('[data-card-active="true"] [data-testid="profile-following-strip"] a');
    await page.waitForTimeout(800);

    const coldResult = await page.evaluate(() => {
      ((window as unknown as Record<string, MutationObserver>).__coldMo)?.disconnect();
      const diag = (
        window as unknown as Record<string, { layoutShifts: Array<{ value: number }> }>
      ).__antiFlickerDiag;
      const frames = (
        window as unknown as Record<
          string,
          Array<{
            routeKey: string;
            distBadge: string | null;
            tipTop: number | null;
            postsTop: number | null;
            visibleSkeletons: number;
          }>
        >
      ).__coldFrames;
      return {
        frames,
        totalShifts: diag.layoutShifts.length,
      };
    });

    const initialRoute = coldResult.frames[0]?.routeKey;
    const nextCardFrames = coldResult.frames.filter((f) => f.routeKey && f.routeKey !== initialRoute);
    expect(nextCardFrames.length).toBeGreaterThanOrEqual(1);
    expect(nextCardFrames.every((f) => Boolean(f.distBadge))).toBe(true);
    expect(nextCardFrames.every((f) => f.visibleSkeletons === 0)).toBe(true);
    expect(new Set(nextCardFrames.map((f) => f.tipTop)).size).toBe(1);
    expect(new Set(nextCardFrames.map((f) => f.postsTop)).size).toBe(1);
    expect(coldResult.totalShifts).toBe(idleResult.shiftsBeforeProfile);

    // 4. Horizontal avatar strips must let vertical wheel events propagate to the card body
    //    and only capture genuinely horizontal or Shift+wheel gestures (with overscroll-x-contain).
    const wheelCheck = await page.evaluate(() => {
      const card = document.querySelector('aside [data-card-active="true"]');
      const scrollBody = card?.querySelector('[data-testid="profile-scroll-body"]') as HTMLElement | null;
      const stripScroller = card?.querySelector(
        '[data-testid="profile-following-strip"] .overflow-x-auto'
      ) as HTMLElement | null;
      if (!scrollBody || !stripScroller) return null;

      const cs = getComputedStyle(stripScroller);
      stripScroller.scrollLeft = 0;

      let parentSawVertical = false;
      let parentSawHorizontal = false;
      const onParentWheel = (ev: WheelEvent) => {
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) parentSawVertical = true;
        else parentSawHorizontal = true;
      };
      scrollBody.addEventListener("wheel", onParentWheel);

      const verticalEv = new WheelEvent("wheel", {
        deltaX: 0,
        deltaY: 160,
        bubbles: true,
        cancelable: true,
      });
      stripScroller.dispatchEvent(verticalEv);
      const scrollLeftAfterVertical = stripScroller.scrollLeft;

      const horizontalEv = new WheelEvent("wheel", {
        deltaX: 160,
        deltaY: 10,
        bubbles: true,
        cancelable: true,
      });
      stripScroller.dispatchEvent(horizontalEv);
      const scrollLeftAfterHorizontal = stripScroller.scrollLeft;

      const shiftVerticalEv = new WheelEvent("wheel", {
        deltaX: 0,
        deltaY: 120,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      stripScroller.dispatchEvent(shiftVerticalEv);
      const scrollLeftAfterShift = stripScroller.scrollLeft;

      scrollBody.removeEventListener("wheel", onParentWheel);
      return {
        overscrollX: cs.overscrollBehaviorX,
        overscrollY: cs.overscrollBehaviorY,
        verticalPrevented: verticalEv.defaultPrevented,
        parentSawVertical,
        scrollLeftAfterVertical,
        horizontalPrevented: horizontalEv.defaultPrevented,
        parentSawHorizontal,
        scrollLeftAfterHorizontal,
        shiftPrevented: shiftVerticalEv.defaultPrevented,
        scrollLeftAfterShift,
      };
    });

    expect(wheelCheck).not.toBeNull();
    expect(wheelCheck!.overscrollX).toBe("contain");
    expect(wheelCheck!.overscrollY).toBe("auto");
    expect(wheelCheck!.verticalPrevented).toBe(false);
    expect(wheelCheck!.parentSawVertical).toBe(true);
    expect(wheelCheck!.scrollLeftAfterVertical).toBe(0);
    expect(wheelCheck!.horizontalPrevented).toBe(true);
    expect(wheelCheck!.parentSawHorizontal).toBe(false);
    expect(wheelCheck!.scrollLeftAfterHorizontal).toBeGreaterThan(0);
    expect(wheelCheck!.shiftPrevented).toBe(true);
    expect(wheelCheck!.scrollLeftAfterShift).toBeGreaterThan(wheelCheck!.scrollLeftAfterHorizontal);

    // On mobile touch viewports, desktop hover chevrons stay hidden.
    const mobileArrowDisplay = await page
      .locator('[data-card-active="true"] [data-testid="profile-following-strip"] [data-scroll-chevron="right"]')
      .evaluate((el) => getComputedStyle(el).display);
    expect(mobileArrowDisplay).toBe("none");

    await ctx.close();

    // 5. Desktop fine-pointer: hover edge chevrons, mouse click-drag without accidental navigation,
    //    and vertical-wheel fallback on standalone top-bar chips (no vertical scroll parent).
    const desktopCtx = await browser.newContext({ viewport: { width: 820, height: 760 } });
    const dPage = await desktopCtx.newPage();
    dPage.on("pageerror", (err) => pageErrors.push(err.message));
    await dPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await dPage.waitForFunction(
      () =>
        /[1-9][0-9,]*\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph"),
      null,
      { timeout: 25_000 }
    );

    // Top-bar chips overflow at 820px width and have no vertical scroll parent -> plain wheel scrolls them horizontally.
    const topChipsWheel = await dPage.evaluate(() => {
      const chips = document.querySelector('[data-testid="graph-control-chips"]') as HTMLElement | null;
      if (!chips) return null;
      chips.scrollLeft = 0;
      const overflows = chips.scrollWidth > chips.clientWidth + 2;
      const ev = new WheelEvent("wheel", { deltaX: 0, deltaY: 140, bubbles: true, cancelable: true });
      chips.dispatchEvent(ev);
      return { overflows, prevented: ev.defaultPrevented, scrollLeft: chips.scrollLeft };
    });
    expect(topChipsWheel).not.toBeNull();
    if (topChipsWheel!.overflows) {
      expect(topChipsWheel!.prevented).toBe(true);
      expect(topChipsWheel!.scrollLeft).toBeGreaterThan(0);
    }

    // Open root ProfileCard and test hover chevrons + mouse click-drag on profile-distance-1-strip.
    await dPage.click('[data-testid="topbar-viewing-as-toggle"]');
    const stripWrap = dPage.locator('[data-card-active="true"] [data-testid="profile-distance-1-strip"] .hscroll-wrap');
    const stripScroller = stripWrap.locator(".overflow-x-auto");
    await expect(stripScroller.locator("a").first()).toBeVisible({ timeout: 10_000 });
    const rootUrl = dPage.url();

    // Hover strip -> right chevron becomes visible & clicking scrolls sideways, revealing left chevron.
    await stripWrap.hover();
    const rightBtn = stripWrap.locator('[data-scroll-chevron="right"]');
    const leftBtn = stripWrap.locator('[data-scroll-chevron="left"]');
    await expect.poll(() => rightBtn.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0.9);
    await rightBtn.click();
    await expect.poll(() => stripScroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await stripWrap.hover();
    await expect.poll(() => leftBtn.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0.9);
    await leftBtn.click();
    await expect.poll(() => stripScroller.evaluate((el) => el.scrollLeft)).toBe(0);

    // Mouse click-drag starting on an avatar link scrolls horizontally without navigating away.
    const box = (await stripScroller.boundingBox())!;
    await dPage.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
    await dPage.mouse.down();
    await dPage.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2, { steps: 8 });
    await dPage.mouse.up();
    await expect.poll(() => stripScroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(30);
    expect(dPage.url()).toBe(rootUrl);

    await desktopCtx.close();
    expect(pageErrors).toEqual([]);
  });

  test("Clusters selector stays visible in Distance color mode and incremental patch keeps pinned nodes stationary", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const patches: Array<{ maxPinnedDrift: number; pinnedCount: number; unpinnedCount: number }> = [];
      let lastPositions: Float32Array | null = null;
      let lastPatchSeed: Float32Array | null = null;
      let lastPatchMask: Uint8Array | null = null;
      let graphWorkerRef: Worker | null = null;
      let sampleFollows: string[] = [];
      (window as unknown as Record<string, unknown>).__patchStability = {
        patches,
        triggerRootPatch: () => {
          if (!graphWorkerRef || sampleFollows.length < 2) return false;
          const tags = sampleFollows.slice(1).map((pk) => ["p", pk]);
          graphWorkerRef.postMessage({
            id: 999_888,
            type: "applyEvents",
            refreshLayout: true,
            events: [
              {
                kind: 3,
                pubkey: sampleFollows[0],
                created_at: Math.floor(Date.now() / 1000) + 60,
                tags,
              },
            ],
          });
          return true;
        },
      };

      const OrigWorker = window.Worker;
      window.Worker = function (url: string | URL, opts?: WorkerOptions) {
        const w = new OrigWorker(url, opts);
        const urlStr = String(url);
        const isLayout = urlStr.includes("layout");
        if (!isLayout && !graphWorkerRef) {
          graphWorkerRef = w;
          w.addEventListener("message", (ev: MessageEvent) => {
            const msg = ev.data as {
              ok?: boolean;
              result?: { pubKeys?: string[]; rootIndex?: number; distances?: Uint8Array };
            } | null;
            if (sampleFollows.length === 0 && msg?.ok && msg.result?.pubKeys && msg.result?.distances) {
              const { pubKeys, distances, rootIndex = 0 } = msg.result;
              const rootPk = pubKeys[rootIndex];
              if (rootPk) {
                const list = [rootPk];
                for (let i = 0; i < pubKeys.length; i++) {
                  if (distances[i] === 1) list.push(pubKeys[i]);
                }
                if (list.length > 5) sampleFollows = list;
              }
            }
          });
        }
        if (isLayout) {
          const origPost = w.postMessage.bind(w);
          w.postMessage = ((data: Record<string, unknown>, transfer?: Transferable[]) => {
            if (data?.type === "patch" && data.seedPositions instanceof Float32Array && data.pinnedMask instanceof Uint8Array) {
              lastPatchSeed = new Float32Array(data.seedPositions);
              lastPatchMask = new Uint8Array(data.pinnedMask);
            }
            return transfer ? origPost(data, transfer) : origPost(data);
          }) as typeof w.postMessage;
          w.addEventListener("message", (ev: MessageEvent) => {
            const d = ev.data as { type?: string; positions?: Float32Array } | null;
            if (d?.type === "positions" && d.positions) {
              lastPositions = new Float32Array(d.positions);
              if (lastPatchSeed && lastPatchMask && lastPositions.length === lastPatchSeed.length) {
                let maxDrift = 0;
                let pinnedCount = 0;
                let unpinnedCount = 0;
                for (let i = 0; i < lastPatchMask.length; i++) {
                  if (lastPatchMask[i] === 1) {
                    pinnedCount++;
                    const dx = lastPositions[i * 3] - lastPatchSeed[i * 3];
                    const dy = lastPositions[i * 3 + 1] - lastPatchSeed[i * 3 + 1];
                    const dz = lastPositions[i * 3 + 2] - lastPatchSeed[i * 3 + 2];
                    const drift = Math.hypot(dx, dy, dz);
                    if (drift > maxDrift) maxDrift = drift;
                  } else {
                    unpinnedCount++;
                  }
                }
                patches.push({ maxPinnedDrift: maxDrift, pinnedCount, unpinnedCount });
                lastPatchSeed = null;
                lastPatchMask = null;
              }
            }
          });
        }
        return w;
      } as unknown as typeof Worker;
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /[1-9][0-9,]*\s+stars/.test(document.body.innerText || "") &&
        !(document.body.innerText || "").includes("Building subgraph"),
      null,
      { timeout: 25_000 }
    );
    await page.waitForTimeout(1_000);

    // 1. Clusters selector is visible in Clusters mode AND stays visible after switching Color to Distance.
    const clustersBtn = page.getByRole("button", { name: "Maximum clusters" });
    await expect(clustersBtn).toBeVisible();
    await page.getByRole("button", { name: "Color mode" }).click();
    await page.getByRole("option", { name: "Distance" }).click();
    await expect(clustersBtn).toBeVisible();

    // 2. Trigger an incremental root patch and verify every pinned existing node moves 0.000px.
    const triggered = await page.evaluate(() =>
      (
        window as unknown as {
          __patchStability: { triggerRootPatch: () => boolean };
        }
      ).__patchStability.triggerRootPatch()
    );
    expect(triggered).toBe(true);

    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __patchStability: { patches: Array<{ maxPinnedDrift: number }> };
          }
        ).__patchStability.patches.length >= 1,
      null,
      { timeout: 15_000 }
    );

    const patches = await page.evaluate(
      () =>
        (
          window as unknown as {
            __patchStability: {
              patches: Array<{ maxPinnedDrift: number; pinnedCount: number; unpinnedCount: number }>;
            };
          }
        ).__patchStability.patches
    );
    expect(patches.length).toBeGreaterThanOrEqual(1);
    expect(patches[0].pinnedCount).toBeGreaterThan(1000);
    expect(patches[0].maxPinnedDrift).toBe(0);

    await context.close();
    expect(pageErrors).toEqual([]);
  });
});
