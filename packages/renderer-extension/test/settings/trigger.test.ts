import { describe, expect, it, vi } from "vitest";

import {
  inspectRendererSettingsContract,
  installProvidersHeaderTrigger,
  installRendererSettingsRailTrigger,
  installRendererUpdateRailTrigger,
  mountRendererSettingsTrigger,
} from "../../src/settings/trigger.js";

class FakeElement {
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, (event: { stopPropagation(): void }) => void>();
  readonly classList = { add: vi.fn() };
  readonly style: Record<string, string | ((name: string, value: string) => void)> = {};
  disabled = false;
  isConnected = true;
  parentElement: FakeElement | null = null;
  title = "";
  type = "";

  constructor(
    readonly tagName = "DIV",
    readonly height = 36,
    readonly left = 0,
    private readonly explicitWidth: number | null = null,
  ) {
    this.style.setProperty = (name: string, value: string) => {
      this.style[name] = value;
    };
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): FakeElement | null {
    return this.children.at(-1) ?? null;
  }
  get nextSibling(): FakeElement | null {
    if (!this.parentElement) return null;
    const index = this.parentElement.children.indexOf(this);
    return this.parentElement.children[index + 1] ?? null;
  }
  addEventListener(name: string, listener: (event: { stopPropagation(): void }) => void): void {
    this.listeners.set(name, listener);
  }
  append(...children: FakeElement[]): void {
    for (const child of children) this.insertBefore(child, null);
  }
  appendChild(child: FakeElement): FakeElement {
    return this.insertBefore(child, null);
  }
  dispatch(name: string): void {
    this.listeners.get(name)?.({ stopPropagation: vi.fn() });
  }
  getBoundingClientRect(): DOMRect {
    // 与真实 DOM 一致：隐藏的标签页既没有宽高，也就不会被当作可插入的锚点。
    const width = this.explicitWidth ?? (this.height > 0 ? 52 : 0);
    return {
      left: this.left,
      right: this.left + width,
      top: 0,
      bottom: this.height,
      width,
      height: this.height,
    } as DOMRect;
  }
  contains(node: FakeElement | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    child.remove();
    child.parentElement = this;
    child.isConnected = true;
    const index = before ? this.children.indexOf(before) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  matches(selector: string): boolean {
    // 逗号分隔的选择器组：任一分支命中即可（codexhost 注入控件选择器就是一组）。
    if (selector.includes(",")) {
      return selector.split(",").some((part) => this.matches(part.trim()));
    }
    const match = /^([a-z]*)\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(
      selector.replace(/^:scope\s*>\s*/u, ""),
    );
    if (!match) return false;
    const [, tag, name, value] = match;
    if (tag && tag.toUpperCase() !== this.tagName) return false;
    return (
      name !== undefined &&
      this.attributes.has(name) &&
      (value === undefined || this.attributes.get(name) === value)
    );
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    // `:scope > x` 只匹配直接子节点；其余选择器按后代匹配。
    if (selector.startsWith(":scope > ")) {
      return this.children.filter((child) => child.matches(selector));
    }
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  remove(): void {
    if (this.parentElement) {
      const index = this.parentElement.children.indexOf(this);
      if (index >= 0) this.parentElement.children.splice(index, 1);
    }
    this.parentElement = null;
    this.isConnected = false;
  }
  removeEventListener(name: string): void {
    this.listeners.delete(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  toggleAttribute(name: string, force: boolean): void {
    if (force) this.attributes.set(name, "");
    else this.attributes.delete(name);
  }
}

interface FakeRail {
  rail: FakeElement;
  destinations: FakeElement;
  home: FakeElement;
  more: FakeElement;
  divider: FakeElement;
  plugins: FakeElement;
}

// Live Desktop structure: nav > [border, scrolling destinations, footer].
// The scrolling column contains Home … More, then a divider and pinned plugins.
function createFakeRail(options: { visible?: boolean; destinations?: boolean } = {}): FakeRail {
  const rail = new FakeElement("NAV", options.visible === false ? 0 : 837);
  rail.setAttribute("data-app-navigation-rail", "true");
  const destinations = new FakeElement();
  const home = new FakeElement("BUTTON");
  if (options.destinations !== false) {
    home.setAttribute("data-sidebar-destination", "builtin:home");
  }
  const more = new FakeElement("BUTTON");
  more.setAttribute("aria-haspopup", "dialog");
  const divider = new FakeElement();
  const plugins = new FakeElement();
  if (options.destinations !== false) {
    const plugin = new FakeElement("BUTTON");
    plugin.setAttribute("data-sidebar-destination", "builtin:pull-requests");
    plugins.append(plugin);
  }
  destinations.append(home, more, divider, plugins);
  rail.append(new FakeElement(), destinations, new FakeElement());
  return { rail, destinations, home, more, divider, plugins };
}

interface FakeLiveHeader {
  hiddenHeader: FakeElement;
  header: FakeElement;
  startSlot: FakeElement;
  endSlot: FakeElement;
  toolbar: FakeElement;
  actions: FakeElement;
  nativeFocusArea: FakeElement;
  nativeButton: FakeElement;
  innerFocusArea: FakeElement;
}

// Live Desktop 26.1120: every tab keeps its own header in the DOM and hides the inactive ones
// with `display: none !important`, so only one header has a layout box. The right-hand controls
// live in a `data-app-shell-header-toolbar` -> `ms-auto` row whose outermost
// `data-app-shell-focus-area` is the native action group.
function createLiveHeader(): FakeLiveHeader {
  const hiddenHeader = new FakeElement("HEADER", 0, 0, 0);
  hiddenHeader.setAttribute("data-pip-obstacle", "app-shell-header");
  const hiddenSlot = new FakeElement("DIV", 0, 0, 0);
  hiddenSlot.setAttribute("data-app-shell-header-slot", "true");
  hiddenHeader.append(hiddenSlot);

  const header = new FakeElement("HEADER", 46, 0, 2056);
  header.setAttribute("data-pip-obstacle", "app-shell-header");
  const startSlot = new FakeElement("DIV", 36, 300, 800);
  startSlot.setAttribute("data-app-shell-header-slot", "true");
  const endSlot = new FakeElement("DIV", 46, 1500, 540);
  endSlot.setAttribute("data-app-shell-header-slot", "true");
  const toolbar = new FakeElement("DIV", 46, 1500, 540);
  toolbar.setAttribute("data-app-shell-header-toolbar", "true");
  const actions = new FakeElement("DIV", 46, 1500, 540);
  const nativeFocusArea = new FakeElement("DIV", 26, 1918, 26);
  nativeFocusArea.setAttribute("data-app-shell-focus-area", "true");
  const nativeButton = new FakeElement("BUTTON", 26, 1918, 26);
  const innerFocusArea = new FakeElement("DIV", 22, 1920, 22);
  innerFocusArea.setAttribute("data-app-shell-focus-area", "true");
  nativeButton.append(innerFocusArea);
  nativeFocusArea.append(nativeButton);
  actions.append(nativeFocusArea);
  toolbar.append(actions);
  endSlot.append(toolbar);
  header.append(startSlot, endSlot);
  return {
    hiddenHeader,
    header,
    startSlot,
    endSlot,
    toolbar,
    actions,
    nativeFocusArea,
    nativeButton,
    innerFocusArea,
  };
}

function stubLiveHeaderDocument(current: () => FakeElement[]): Document {
  const document = {
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
    querySelector: (selector: string) =>
      selector === 'header[data-pip-obstacle="app-shell-header"]' ? (current()[0] ?? null) : null,
    querySelectorAll: (selector: string) =>
      selector === 'header[data-pip-obstacle="app-shell-header"]' ? current() : [],
  } as unknown as Document;
  vi.stubGlobal("document", document);
  return document;
}

function stubSettingsHeaderDocument(): {
  document: Document;
  surface: FakeElement;
  nativeActionGroup: FakeElement;
} {
  const header = new FakeElement("HEADER", 44);
  header.setAttribute("data-pip-obstacle", "app-shell-header");
  const surface = new FakeElement();
  surface.setAttribute("data-testid", "app-shell-header-context-menu-surface");
  const nativeActionGroup = new FakeElement();
  nativeActionGroup.setAttribute("data-app-shell-header-obstacle", "true");
  surface.append(nativeActionGroup);
  header.append(surface);
  const document = {
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
    querySelector: (selector: string) =>
      selector === 'header[data-pip-obstacle="app-shell-header"]' ? header : null,
  } as unknown as Document;
  return { document, surface, nativeActionGroup };
}

function stubRailDocument(current: () => FakeElement): Document {
  const document = {
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
    createElementNS: () => new FakeElement("SVG"),
    querySelector: (selector: string) =>
      selector === "nav[data-app-navigation-rail]" ? current() : null,
    querySelectorAll: (selector: string) =>
      selector === "nav[data-app-navigation-rail]" ? [current()] : [],
  } as unknown as Document;
  vi.stubGlobal("document", document);
  return document;
}

describe("Renderer settings navigation rail trigger", () => {
  it("keeps the providers trigger clickable inside the pointer-events-none header surface", () => {
    const fixture = stubSettingsHeaderDocument();
    const opened = vi.fn();
    const control = installProvidersHeaderTrigger({
      ownerDocument: fixture.document,
      label: "多供应商配置",
      onOpen: opened,
    });
    try {
      expect(control.refresh()).toBe(true);
      const button = fixture.surface.children[0] as FakeElement;
      expect(button.style.pointerEvents).toBe("auto");
      expect(button.nextSibling).toBe(fixture.nativeActionGroup);
      button.dispatch("click");
      expect(opened).toHaveBeenCalledWith(button);
    } finally {
      control.dispose();
    }
  });

  it("ignores hidden tab headers and mounts beside the visible header's native actions", () => {
    const fixture = createLiveHeader();
    const document = stubLiveHeaderDocument(() => [fixture.hiddenHeader, fixture.header]);
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      // 隐藏标签页的 header 宽度为 0，控件不能挂进去。
      expect(fixture.hiddenHeader.children).toEqual([fixture.hiddenHeader.children[0]]);
      // 只认最外层的 focus area：插到内层会被塞进原生按钮容器。
      expect(fixture.actions.children.at(0)?.hasAttribute("data-codexhost-providers-trigger")).toBe(
        true,
      );
      expect(fixture.actions.children.at(1)).toBe(fixture.nativeFocusArea);
      expect(fixture.innerFocusArea.children).toEqual([]);
    } finally {
      control.dispose();
    }
  });

  it("falls back to the rightmost visible slot when the header has no toolbar", () => {
    const header = new FakeElement("HEADER", 46, 0, 2056);
    header.setAttribute("data-pip-obstacle", "app-shell-header");
    const startSlot = new FakeElement("DIV", 36, 300, 800);
    startSlot.setAttribute("data-app-shell-header-slot", "true");
    const endSlot = new FakeElement("DIV", 46, 1500, 540);
    endSlot.setAttribute("data-app-shell-header-slot", "true");
    header.append(startSlot, endSlot);
    const document = stubLiveHeaderDocument(() => [header]);
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      expect(header.children.at(-1)).toBe(endSlot);
      expect(header.children.at(-2)?.hasAttribute("data-codexhost-providers-trigger")).toBe(true);
      expect(header.children.at(-2)?.parentElement).toBe(header);
    } finally {
      control.dispose();
    }
  });

  it("anchors on the trailing toolbar row even when that row has no box", () => {
    const header = new FakeElement("HEADER", 46, 0, 2056);
    header.setAttribute("data-pip-obstacle", "app-shell-header");
    const slot = new FakeElement("DIV", 46, 2016, 40);
    slot.setAttribute("data-app-shell-header-slot", "end");
    const toolbar = new FakeElement("DIV", 46, 520, 1490);
    toolbar.setAttribute("data-app-shell-header-toolbar", "true");
    const content = new FakeElement("DIV", 0, 528, 1474);
    // 真实 Desktop 里这一行是 0×0，真正的按钮画在 slot 覆盖层中。
    const actions = new FakeElement("DIV", 0, 0, 0);
    toolbar.append(content, actions);
    header.append(slot, toolbar);
    const document = stubLiveHeaderDocument(() => [header]);
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      // 插在工具栏末尾动作行之前，由原生 flex 排版到右侧按钮组左边。
      expect(toolbar.children[0]).toBe(content);
      expect(toolbar.children[1]?.hasAttribute("data-codexhost-providers-trigger")).toBe(true);
      expect(toolbar.children[2]).toBe(actions);
    } finally {
      control.dispose();
    }
  });

  it("still mounts when the document stub only offers querySelector", () => {
    const header = new FakeElement("HEADER", 46, 0, 2056);
    header.setAttribute("data-pip-obstacle", "app-shell-header");
    const slot = new FakeElement("DIV", 46, 400, 300);
    slot.setAttribute("data-test-id", "header-shell-slot");
    header.append(slot);
    const document = {
      createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
      querySelector: (selector: string) =>
        selector === 'header[data-pip-obstacle="app-shell-header"]' ? header : null,
    } as unknown as Document;
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      expect(header.children.at(0)?.hasAttribute("data-codexhost-providers-trigger")).toBe(true);
      expect(header.children.at(1)).toBe(slot);
    } finally {
      control.dispose();
    }
  });

  it("re-inserts the providers trigger when the native header reorders its own nodes", () => {
    const fixture = createLiveHeader();
    const document = stubLiveHeaderDocument(() => [fixture.header]);
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      const button = fixture.actions.children[0] as FakeElement;
      // React 在动作组前插入了一个原生控件：`nextSibling` 不再是锚点时也要搬回去。
      fixture.actions.insertBefore(new FakeElement("BUTTON"), fixture.nativeFocusArea);
      expect(button.nextSibling).not.toBe(fixture.nativeFocusArea);
      expect(control.refresh()).toBe(true);
      expect(button.nextSibling).toBe(fixture.nativeFocusArea);
    } finally {
      control.dispose();
    }
  });

  it("does not fight the recovery entry mounted right after the providers trigger", () => {
    const fixture = createLiveHeader();
    const document = stubLiveHeaderDocument(() => [fixture.header]);
    const control = installProvidersHeaderTrigger({
      ownerDocument: document,
      label: "多供应商配置",
      onOpen: vi.fn(),
    });
    try {
      expect(control.refresh()).toBe(true);
      // 恢复入口由 buddy 控制挂到 providers 之后、锚点之前。
      const recovery = new FakeElement();
      recovery.setAttribute("data-codexhost-recovery-trigger", "");
      fixture.actions.insertBefore(recovery, fixture.nativeFocusArea);
      const insert = vi.spyOn(fixture.actions, "insertBefore");
      for (let index = 0; index < 20; index += 1) expect(control.refresh()).toBe(true);
      // 两个自家控件互不认作“位置错了”，scan 不再改写 DOM。
      expect(insert).not.toHaveBeenCalled();
      expect(fixture.actions.children.slice(0, 3)).toEqual([
        fixture.actions.children[0],
        recovery,
        fixture.nativeFocusArea,
      ]);
    } finally {
      control.dispose();
    }
  });

  it("keeps settings and update icons in stable order across DOM reconciliation", () => {
    const rail = createFakeRail();
    const document = stubRailDocument(() => rail.rail);
    try {
      const settings = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      const update = installRendererUpdateRailTrigger({ ownerDocument: document, onOpen: vi.fn() });
      update.setState(true, "Download update");
      update.refresh();
      const insert = vi.spyOn(rail.destinations, "insertBefore");
      for (let index = 0; index < 50; index++) {
        settings.refresh();
        update.refresh();
      }
      expect(insert).not.toHaveBeenCalled();
      expect(rail.destinations.children).toEqual([
        rail.home,
        rail.more,
        rail.divider,
        rail.plugins,
        settings.root,
        update.root,
      ]);
      update.dispose();
      settings.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("badges the icon for updates and opens the Updates page directly", () => {
    const document = stubRailDocument(() => createFakeRail().rail);
    try {
      const opened = vi.fn();
      const control = mountRendererSettingsTrigger(
        "test",
        true,
        (opener, pageId) => opened(opener, pageId),
        document,
      );
      const button = control.button as unknown as FakeElement;
      const badge = button.children[1];

      expect(button.style.width).toBe("36px");
      expect(button.style.color).toContain("--color-text-secondary-ghost");
      expect(button.children[0]?.style.backgroundColor).toBe("currentColor");
      expect(button.children[0]?.style.maskImage).toMatch(/^url\(/u);
      expect(badge?.style.display).toBe("none");
      button.dispatch("click");
      expect(opened).toHaveBeenLastCalledWith(control.button, undefined);

      control.setUpdateAvailable(true);
      expect(badge?.style.display).toBe("block");
      expect(control.button.title).toBe("Codex Buddy settings · A new version is available.");
      expect(control.root.hasAttribute("data-update-available")).toBe(true);
      button.dispatch("click");
      expect(opened).toHaveBeenLastCalledWith(control.button, "updates");

      control.setUpdateAvailable(false);
      expect(badge?.style.display).toBe("none");
      expect(control.button.title).toBe("Codex Buddy settings");
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mounts after pinned plugins, outside their native drag container", () => {
    const shell = createFakeRail();
    const document = stubRailDocument(() => shell.rail);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });

      expect(shell.destinations.children).toEqual([
        shell.home,
        shell.more,
        shell.divider,
        shell.plugins,
        control.root,
      ]);
      expect(shell.plugins.children).toHaveLength(1);
      control.dispose();
      expect(shell.destinations.children).toEqual([
        shell.home,
        shell.more,
        shell.divider,
        shell.plugins,
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("remounts when Codex replaces the navigation rail", () => {
    const shell = createFakeRail();
    let current = shell.rail;
    const document = stubRailDocument(() => current);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      const replacement = createFakeRail();
      current = replacement.rail;

      expect(control.refresh()).toBe(true);
      expect(shell.destinations.children).toEqual([
        shell.home,
        shell.more,
        shell.divider,
        shell.plugins,
      ]);
      expect(replacement.destinations.children).toEqual([
        replacement.home,
        replacement.more,
        replacement.divider,
        replacement.plugins,
        control.root,
      ]);
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows the native selected treatment while the settings page is open", () => {
    const shell = createFakeRail();
    let current = shell.rail;
    const document = stubRailDocument(() => current);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      const button = () => control.root?.children[0] as unknown as FakeElement;

      control.setSelected(true);
      expect(button().attributes.get("aria-current")).toBe("page");
      expect(button().style.background).toContain("--color-background-secondary-ghost-hover");
      button().dispatch("pointerleave");
      expect(button().style.background).toContain("--color-background-secondary-ghost-hover");

      // A rail remount keeps the selection.
      current = createFakeRail().rail;
      expect(control.refresh()).toBe(true);
      expect(button().attributes.get("aria-current")).toBe("page");

      control.setSelected(false);
      expect(button().attributes.has("aria-current")).toBe(false);
      expect(button().style.background).toBe("transparent");
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mounts last when the rail has no More button", () => {
    const shell = createFakeRail();
    shell.more.remove();
    shell.divider.remove();
    shell.plugins.remove();
    const document = stubRailDocument(() => shell.rail);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      expect(shell.destinations.children).toEqual([shell.home, control.root]);
      expect(control.refresh()).toBe(true);
      expect(shell.destinations.children).toEqual([shell.home, control.root]);
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays below More when there are no pinned plugins", () => {
    const shell = createFakeRail();
    shell.divider.remove();
    shell.plugins.remove();
    const document = stubRailDocument(() => shell.rail);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      expect(shell.destinations.children).toEqual([shell.home, shell.more, control.root]);

      // Native plugins can appear after our initial mount.
      shell.destinations.append(shell.divider, shell.plugins);
      expect(control.refresh()).toBe(true);
      expect(shell.destinations.children).toEqual([
        shell.home,
        shell.more,
        shell.divider,
        shell.plugins,
        control.root,
      ]);
      const insert = vi.spyOn(shell.destinations, "insertBefore");
      expect(control.refresh()).toBe(true);
      expect(insert).not.toHaveBeenCalled();

      shell.divider.remove();
      shell.plugins.remove();
      expect(control.refresh()).toBe(true);
      expect(shell.destinations.children).toEqual([shell.home, shell.more, control.root]);
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays put when another injected control mounts before the owned trigger", () => {
    const shell = createFakeRail();
    const document = stubRailDocument(() => shell.rail);
    try {
      const control = installRendererSettingsRailTrigger({
        available: true,
        onOpen: vi.fn(),
        ownerDocument: document,
      });
      const foreign = new FakeElement();
      shell.destinations.insertBefore(foreign, control.root as unknown as FakeElement);

      expect(control.refresh()).toBe(true);
      expect(shell.destinations.children).toEqual([
        shell.home,
        shell.more,
        shell.divider,
        shell.plugins,
        foreign,
        control.root,
      ]);
      control.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("unmounts while the rail is hidden or has no native destinations", () => {
    for (const options of [{ visible: false }, { destinations: false }]) {
      const shell = createFakeRail(options);
      const document = stubRailDocument(() => shell.rail);
      try {
        const control = installRendererSettingsRailTrigger({
          available: true,
          onOpen: vi.fn(),
          ownerDocument: document,
        });
        expect(control.refresh()).toBe(false);
        expect(control.root?.isConnected ?? false).toBe(false);
        expect(shell.destinations.children).toEqual([
          shell.home,
          shell.more,
          shell.divider,
          shell.plugins,
        ]);
        control.dispose();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("counts visible rails with a destination column for the contract audit", () => {
    const visible = createFakeRail();
    expect(inspectRendererSettingsContract(stubRailDocument(() => visible.rail))).toEqual({
      railCount: 1,
      visibleRailCount: 1,
      insertionPointCount: 1,
    });
    const hidden = createFakeRail({ visible: false });
    expect(inspectRendererSettingsContract(stubRailDocument(() => hidden.rail))).toEqual({
      railCount: 1,
      visibleRailCount: 0,
      insertionPointCount: 0,
    });
    vi.unstubAllGlobals();
  });
});
