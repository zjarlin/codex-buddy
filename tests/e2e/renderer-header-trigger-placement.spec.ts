import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import path from "node:path";

const browserExecutable = process.env.CODEXHOST_PLAYWRIGHT_EXECUTABLE_PATH;
if (browserExecutable) test.use({ launchOptions: { executablePath: browserExecutable } });

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { findRendererSettingsHeaderInsertionPoint } from "./packages/renderer-extension/src/settings/trigger.ts";
      globalThis.findRendererSettingsHeaderInsertionPoint = findRendererSettingsHeaderInsertionPoint;
    `,
    resolveDir: path.resolve(import.meta.dirname, "../.."),
    loader: "ts",
  },
  bundle: true,
  format: "iife",
  platform: "browser",
  loader: { ".svg": "dataurl", ".png": "dataurl", ".css": "text" },
  write: false,
});
const bundle = outputFiles[0]?.text;
if (!bundle) throw new Error("Header trigger placement test bundle was not generated");

// Desktop 让每个标签页保留自己的 header，非当前页用 display:none 隐藏；右侧控件收在
// 标题栏 toolbar 的 `ms-auto` 行里，原生动作组是 slot 覆盖层最外层的 focus area。
const liveShell = `<!doctype html><body style="margin:0">
  <header data-pip-obstacle="app-shell-header" data-tab="hidden" style="display:none">
    <div data-app-shell-header-slot="start" style="width:520px;height:46px"></div>
    <div data-app-shell-header-slot="end" style="width:200px;height:46px;position:relative">
      <div style="position:absolute;inset:0;display:flex;justify-content:flex-end">
        <div class="action-row" style="display:flex;align-items:center;gap:8px">
          <div data-app-shell-focus-area="main" style="display:flex;height:26px">
            <button type="button" data-app-shell-focus-area="main" style="width:26px;height:26px">H</button>
          </div>
        </div>
      </div>
    </div>
  </header>
  <header data-pip-obstacle="app-shell-header" data-tab="active" style="display:flex;height:46px;align-items:center">
    <div data-app-shell-header-slot="start" style="width:520px;height:46px"></div>
    <div style="flex:1;height:46px">
      <div data-app-shell-header-toolbar="true" style="display:flex;height:46px">
        <div style="flex:1"></div>
        <div id="toolbar-actions" style="display:flex;justify-content:flex-end;height:0"></div>
      </div>
    </div>
    <div data-app-shell-header-slot="end" style="width:200px;height:46px;position:relative">
      <div style="position:absolute;inset:0;display:flex;justify-content:flex-end">
        <div class="action-row" style="display:flex;align-items:center;gap:8px">
          <div id="native-actions" data-app-shell-focus-area="main" style="display:flex;height:26px">
            <button type="button" data-app-shell-focus-area="main" style="width:26px;height:26px">A</button>
          </div>
        </div>
      </div>
    </div>
  </header>
</body>`;

test("anchors header controls on the visible tab and the outermost native action group", async ({
  page,
}) => {
  await page.route("http://header-placement.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: liveShell }),
  );
  await page.goto("http://header-placement.test/");
  await page.addScriptTag({ content: bundle });

  const placement = await page.evaluate(() => {
    const find = Reflect.get(globalThis, "findRendererSettingsHeaderInsertionPoint") as (
      ownerDocument: Document,
    ) => { parent: Element; before: ChildNode | null } | null;
    const point = find(document);
    if (!point) return null;
    return {
      // 隐藏标签页的 header 没有布局盒子，不能成为插入点。
      hiddenTabOwns: point.parent.closest('header[data-tab="hidden"]') !== null,
      activeTabOwns: point.parent.closest('header[data-tab="active"]') !== null,
      parentIsActionRow: point.parent.classList.contains("action-row"),
      beforeId: (point.before as Element | null)?.id ?? null,
      // 不能插进按钮自己的焦点区，那一层的父节点是原生按钮。
      insertedInsideButton:
        point.parent.tagName === "BUTTON" ||
        Boolean(point.before?.parentElement?.closest("button[data-app-shell-focus-area]")),
    };
  });

  expect(placement, "a hidden tab must not own the header controls").not.toBeNull();
  expect(placement).toMatchObject({
    hiddenTabOwns: false,
    activeTabOwns: true,
    parentIsActionRow: true,
    beforeId: "native-actions",
    insertedInsideButton: false,
  });

  // 真实插入后必须落在当前标签页的 header 内，并且有非零尺寸。
  const mounted = await page.evaluate(() => {
    const find = Reflect.get(globalThis, "findRendererSettingsHeaderInsertionPoint") as (
      ownerDocument: Document,
    ) => { parent: Element; before: ChildNode | null } | null;
    const point = find(document);
    if (!point) return null;
    const probe = document.createElement("button");
    probe.textContent = "多供应商配置";
    probe.setAttribute("data-codexhost-providers-trigger", "");
    Object.assign(probe.style, {
      display: "inline-flex",
      alignItems: "center",
      flex: "0 0 auto",
      height: "26px",
      padding: "0 9px",
    });
    point.parent.insertBefore(probe, point.before);
    const bounds = probe.getBoundingClientRect();
    return {
      width: bounds.width,
      height: bounds.height,
      tab: probe.closest("header")?.getAttribute("data-tab") ?? null,
      siblingOfNativeActions: probe.nextElementSibling?.id ?? null,
    };
  });
  expect(mounted).not.toBeNull();
  expect(mounted?.width ?? 0).toBeGreaterThan(0);
  expect(mounted?.height ?? 0).toBeGreaterThan(0);
  expect(mounted).toMatchObject({ tab: "active", siblingOfNativeActions: "native-actions" });

  // 切换标签页后（原生只翻转 display），控件必须重新锚定到新可见页。
  const afterSwitch = await page.evaluate(() => {
    const find = Reflect.get(globalThis, "findRendererSettingsHeaderInsertionPoint") as (
      ownerDocument: Document,
    ) => { parent: Element; before: ChildNode | null } | null;
    const headers = [...document.querySelectorAll("header")];
    // 模拟原生切换：旧页隐藏、新页显示，控件本体留在旧页 DOM 里。
    headers[1]?.setAttribute("style", "display:none");
    headers[0]?.setAttribute("style", "display:flex;height:46px;align-items:center");
    const point = find(document);
    if (!point) return null;
    const providers = document.querySelector("[data-codexhost-providers-trigger]");
    if (
      providers &&
      (providers.parentElement !== point.parent || providers.nextSibling !== point.before)
    ) {
      point.parent.insertBefore(providers, point.before);
    }
    const bounds = providers?.getBoundingClientRect();
    const sibling = providers?.nextElementSibling as Element | null;
    return {
      tab: providers?.closest("header")?.getAttribute("data-tab") ?? null,
      width: bounds?.width ?? 0,
      siblingOfNativeActions:
        sibling?.getAttribute("data-app-shell-focus-area") === "main"
          ? "native-actions"
          : (sibling?.id ?? null),
    };
  });
  expect(afterSwitch).toMatchObject({ tab: "hidden", siblingOfNativeActions: "native-actions" });
  expect(afterSwitch?.width ?? 0).toBeGreaterThan(0);
});
