import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";

test.describe("rendering", () => {
  test("markdown renders tables, code, task lists and images", async ({ page }) => {
    await page.goto("/p/notes");
    const main = page.getByRole("main");

    const table = main.getByRole("table");
    await expect(table.getByRole("columnheader", { name: "Role" })).toBeVisible();
    await expect(table.getByRole("cell", { exact: true, name: "Alice" })).toBeVisible();

    await expect(
      main.getByRole("code").filter({ hasText: "const answer: number = 42;" }),
    ).toBeVisible();

    await expect(main.getByRole("checkbox").first()).toBeChecked();
    await expect(main.getByRole("checkbox").nth(1)).not.toBeChecked();

    const logo = main.getByRole("img", { name: "Logo" });
    await expect(logo).toBeVisible();
    await expect
      .poll(async () => logo.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
  });

  test("inline code is shown without literal backticks", async ({ page }) => {
    await page.goto("/p/guide/setup");
    const code = page.getByRole("main").getByRole("code").filter({ hasText: "cache_dir" });
    await expect(code).toBeVisible();
    const pseudo = await code.evaluate((el) => [
      getComputedStyle(el, "::before").content,
      getComputedStyle(el, "::after").content,
    ]);
    expect(pseudo).toEqual(["none", "none"]);
  });

  test("a formula shows once and uses the KaTeX fonts", async ({ page }) => {
    await page.goto("/p/math");
    const formula = page.getByRole("main").locator(".katex").first();
    // The MathML copy is for screen readers. The stylesheet clips it to a pixel.
    await expect(formula.locator(".katex-mathml")).toHaveCSS("position", "absolute");
    await expect
      .poll(async () =>
        page.evaluate(() =>
          [...document.fonts].some(
            (font) => font.family.includes("KaTeX_Math") && font.status === "loaded",
          ),
        ),
      )
      .toBe(true);
  });

  test("a slide deck renders every slide with page numbers", async ({ page }) => {
    await page.goto("/p/deck");
    const main = page.getByRole("main");
    for (const [index, title] of ["First Slide", "Second Slide", "Third Slide"].entries()) {
      await expect(main.getByRole("heading", { name: title }).last()).toBeVisible();
      // Each slide's number shows on the slide and on its thumbnail.
      await expect(
        main.getByText(`${String(index + 1)} / 3`, { exact: true }).first(),
      ).toBeVisible();
    }
    await expect(main.getByRole("button", { name: "Paginate mode" })).toBeVisible();
  });

  test("a CSV file renders as a grid", async ({ page }) => {
    await page.goto("/p/data.csv");
    const table = page.getByRole("main").getByRole("table");
    await expect(table.getByRole("row", { name: "2 apples 3" })).toBeVisible();
    await expect(table.getByRole("row", { name: "3 pears 5" })).toBeVisible();
  });

  test("a code file shows its source", async ({ page }) => {
    await page.goto("/p/script.ts");
    await expect(
      page.getByRole("main").getByText('export const greeting = "hello from script";'),
    ).toBeVisible();
  });

  test("a kumidraw file renders as a diagram with its icons", async ({ page }) => {
    const packRequest = page.waitForRequest(/\/api\/icons\/devicon$/u);
    await page.goto("/p/diagram.kumidraw");
    const diagram = page.getByRole("main").locator("svg").filter({ hasText: "Client" });
    await expect(diagram).toBeVisible();
    await expect(diagram).toContainText("Server");

    // Icon packs load on demand, then the diagram redraws with the real icon
    // instead of the grey fallback.
    await packRequest;
    const icon = diagram.locator("image").first();
    await expect
      .poll(async () => {
        const href = (await icon.getAttribute("href")) ?? "";
        return atob(href.replace(/^data:image\/svg\+xml;base64,/u, ""));
      })
      .not.toContain("#94a3b8");
  });

  test("a mermaid architecture diagram loads only the icon pack it uses", async ({ page }) => {
    const packRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/icons/")) {
        packRequests.push(req.url().replace(/^.*\/api\/icons\//u, ""));
      }
    });
    await page.goto("/p/architecture.mermaid");
    const chart = page.getByRole("img", { name: "Mermaid chart" });
    await expect(chart).toContainText("Web Server");
    await expect.poll(() => packRequests).toEqual(["devicon"]);
  });

  test("a page without diagrams loads no icon packs", async ({ page }) => {
    const packRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/icons")) {
        packRequests.push(req.url());
      }
    });
    await page.goto("/p/notes");
    const main = page.getByRole("main");
    await expect(page.getByRole("heading", { level: 1, name: "Notes" }).first()).toBeVisible();

    // The last block of the page is an image, so waiting for it to decode means
    // the whole markdown body mounted. Anything in the body that wanted an icon
    // pack has asked for it by now.
    const logo = main.getByRole("img", { name: "Logo" });
    await expect
      .poll(async () => logo.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    expect(packRequests).toEqual([]);
  });

  test("a mermaid file renders as a chart", async ({ page }) => {
    await page.goto("/p/flow.mermaid");
    const chart = page.getByRole("img", { name: "Mermaid chart" });
    await expect(chart).toBeVisible();
    await expect(chart).toContainText("Start");
    await expect(chart).toContainText("Finish");
  });

  test("the table of contents lists the page headings", async ({ page }) => {
    await page.goto("/p/guide/setup");
    await page.getByRole("button", { name: "TOC" }).click();
    for (const heading of ["Install", "Configure"]) {
      await expect(page.getByRole("link", { exact: true, name: heading })).toBeVisible();
    }
  });

  test("an email file renders its headers, body and attachment", async ({ page }) => {
    await page.goto("/p/mail/welcome.eml");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "Welcome to the fixture" })).toBeVisible();
    await expect(main.getByText("Alice <alice@example.com>")).toBeVisible();
    await expect(main.getByText("Bob <bob@example.com>")).toBeVisible();

    // The HTML part renders inside its own sandboxed frame.
    const body = page.frameLocator('iframe[title="Email body"]');
    await expect(body.locator("b")).toHaveText("fixture");

    await expect(main.getByRole("button", { name: /invoice\.pdf/u })).toBeVisible();
  });

  test("an email file is read-only even for an editor", async ({ page, request }) => {
    await page.goto("/p/mail/welcome.eml");
    await expect(page.getByRole("heading", { name: "Welcome to the fixture" })).toBeVisible();
    await expect(page.getByRole("button", { exact: true, name: "Edit" })).toHaveCount(0);

    const put = await request.put("/api/file?path=mail/welcome.eml", {
      data: { content: "changed" },
    });
    expect(put.status()).toBe(403);

    const post = await request.post("/api/file", {
      data: { content: "x", path: "mail/new.eml" },
    });
    expect(post.status()).toBe(403);

    const rename = await request.post("/api/file/rename", {
      data: { from: "mail/welcome.eml", to: "mail/welcome.md" },
    });
    expect(rename.status()).toBe(403);
  });

  test("a PDF renders as pages, with zoom and a download", async ({ page }) => {
    await page.goto("/p/files/report.pdf");
    const main = page.getByRole("main");
    await expect(main.getByText("2 pages")).toBeVisible();

    const first = main.getByRole("img", { exact: true, name: "Page 1" });
    await expect(first).toBeVisible();
    // The canvas is only a page once pdf.js has painted it.
    await expect
      .poll(async () => first.evaluate((canvas: HTMLCanvasElement) => canvas.width))
      .toBeGreaterThan(0);

    await main.getByRole("button", { name: "Zoom in" }).click();
    await expect(main.getByText("125%")).toBeVisible();
    await expect(main.getByRole("button", { name: "Download" })).toBeVisible();
  });

  test("the pdf.js parts a document needs are served beside the app", async ({ request }) => {
    // pdf.js fetches its worker, CMaps, fonts and decoders at runtime. If the
    // build stops copying them this passes while a Japanese PDF renders blank,
    // so the paths are checked rather than the viewer.
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const pkg: { version: string } = JSON.parse(
      await readFile(
        path.join(import.meta.dir, "..", "node_modules/pdfjs-dist/package.json"),
        "utf8",
      ),
    );
    const base = `/pdf.${pkg.version}`;

    const worker = await request.get(`${base}/pdf.worker.mjs`);
    expect(worker.status()).toBe(200);
    expect(worker.headers()["content-type"]).toBe("application/javascript; charset=utf-8");

    const cmap = await request.get(`${base}/cmaps/UniJIS-UCS2-H.bcmap`);
    expect(cmap.status()).toBe(200);

    const font = await request.get(`${base}/standard_fonts/FoxitSans.pfb`);
    expect(font.status()).toBe(200);

    const wasm = await request.get(`${base}/wasm/openjpeg.wasm`);
    expect(wasm.status()).toBe(200);
    expect(wasm.headers()["content-type"]).toBe("application/wasm");

    // The decoders compile WebAssembly, and a worker's own response is what
    // carries that allowance. The page must not have it: that would let any
    // script on the page compile wasm too.
    expect(worker.headers()["content-security-policy"]).toContain("'wasm-unsafe-eval'");
    const app = await request.get("/p/README");
    expect(app.headers()["content-security-policy"]).not.toContain("wasm-unsafe-eval");
  });

  test("a page far from the viewport gives its pixels back", async ({ page }) => {
    await page.goto("/p/files/long.pdf");
    const main = page.getByRole("main");
    const first = main.getByRole("img", { exact: true, name: "Page 1" });
    await expect
      .poll(async () => first.evaluate((canvas: HTMLCanvasElement) => canvas.width))
      .toBeGreaterThan(0);

    // A page at 900 CSS px is 18 MB of bitmap, so the far ones are released
    // rather than kept for the life of the view.
    await main.getByRole("img", { exact: true, name: "Page 20" }).scrollIntoViewIfNeeded();
    await expect
      .poll(async () => first.evaluate((canvas: HTMLCanvasElement) => canvas.width))
      .toBe(0);

    // And drawn again on the way back, from the document still in memory.
    await first.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => first.evaluate((canvas: HTMLCanvasElement) => canvas.width))
      .toBeGreaterThan(0);
  });

  test("a page fills the pane instead of the browser's default canvas width", async ({ page }) => {
    await page.goto("/p/files/report.pdf");
    const main = page.getByRole("main");
    const first = main.getByRole("img", { exact: true, name: "Page 1" });
    // A canvas with no size of its own is 300x150, and a page that is laid out
    // before the pane has been measured stays at the minimum width.
    await expect
      .poll(async () =>
        first.evaluate((canvas: HTMLCanvasElement) => canvas.getBoundingClientRect().width),
      )
      .toBeGreaterThan(600);
  });

  test("a narrow window does not scroll the document sideways", async ({ page }) => {
    await page.setViewportSize({ height: 900, width: 700 });
    await page.goto("/p/files/report.pdf");
    const pane = page.getByRole("region", { name: "Pages" });
    await expect(pane.getByRole("img", { exact: true, name: "Page 1" })).toBeVisible();
    // The page is sized to the room the pane actually has. A window too narrow
    // for the 900 px maximum must therefore not push the document sideways.
    await expect
      .poll(async () => pane.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
  });

  test("a page just below the fold is drawn before it is scrolled to", async ({ page }) => {
    await page.goto("/p/files/long.pdf");
    const main = page.getByRole("main");
    // The pages scroll inside their own pane, so the margin that says "draw
    // this early" has to be measured against that pane. Measured against the
    // window, a page one screen down is drawn only when it arrives.
    const second = main.getByRole("img", { exact: true, name: "Page 2" });
    await expect
      .poll(async () => second.evaluate((canvas: HTMLCanvasElement) => canvas.width))
      .toBeGreaterThan(0);
  });

  test("a PDF is read-only even for an editor", async ({ page, request }) => {
    await page.goto("/p/files/report.pdf");
    await expect(page.getByRole("heading", { name: "report.pdf" })).toBeVisible();
    await expect(page.getByRole("button", { exact: true, name: "Edit" })).toHaveCount(0);

    const put = await request.put("/api/file?path=files/report.pdf", {
      data: { content: "changed" },
    });
    expect(put.status()).toBe(403);

    const post = await request.post("/api/file", {
      data: { content: "x", path: "files/other.pdf" },
    });
    expect(post.status()).toBe(403);

    const rename = await request.post("/api/file/rename", {
      data: { from: "files/report.pdf", to: "files/report.md" },
    });
    expect(rename.status()).toBe(403);

    // The bytes reach the viewer untouched, so pdf.js can parse them.
    const raw = await request.get("/api/file/raw?path=files/report.pdf");
    expect(raw.status()).toBe(200);
    expect(raw.headers()["content-type"]).toBe("application/octet-stream");
    expect(
      Buffer.from(await raw.body())
        .subarray(0, 5)
        .toString("latin1"),
    ).toBe("%PDF-");
  });

  test("the image library lists repo images", async ({ page }) => {
    await page.goto("/i");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "Image Library" })).toBeVisible();
    // Other tests upload images, so check for the fixture image, not a count.
    await expect(main.getByText(/^\d+ images?$/u)).toBeVisible();
    await expect(main.getByRole("img", { name: "logo.png" })).toBeVisible();
  });
});
