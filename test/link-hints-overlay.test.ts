import { expect, test } from "bun:test";

import { LinkHintsOverlayComponent } from "../src/link-hints-overlay.ts";

const theme = {
  bold: (text: string) => text,
  fg: (_color: string, text: string) => text,
} as never;

function createOverlay(urls: string[]) {
  const selected: string[] = [];
  let closes = 0;
  const component = new LinkHintsOverlayComponent({} as never, urls, theme, {
    onSelect: (url) => selected.push(url),
    onClose: () => {
      closes += 1;
    },
  });
  return { component, selected, closes: () => closes };
}

test("renders labeled links in order", () => {
  const { component } = createOverlay(["https://a.dev/1", "https://b.dev/2"]);
  const lines = component.render(60).join("\n");
  expect(lines).toContain("[a] https://a.dev/1");
  expect(lines).toContain("[b] https://b.dev/2");
});

test("pressing a label selects its URL", () => {
  const { component, selected } = createOverlay(["https://a.dev/1", "https://b.dev/2"]);
  component.handleInput("b");
  expect(selected).toEqual(["https://b.dev/2"]);
});

test("j then Enter selects the second link; escape closes without selecting", () => {
  const { component, selected, closes } = createOverlay(["https://a.dev/1", "https://b.dev/2"]);
  component.handleInput("j");
  component.handleInput("\r");
  expect(selected).toEqual(["https://b.dev/2"]);

  component.handleInput("\x1b");
  expect(closes()).toBe(1);
  expect(selected).toEqual(["https://b.dev/2"]);
});

test("caps shown links at the 52-label pool and reports the rest", () => {
  const urls = Array.from({ length: 60 }, (_, index) => `https://example.com/${index}`);
  const { component, selected } = createOverlay(urls);
  const lines = component.render(60).join("\n");
  expect(lines).toContain("[a] https://example.com/0");
  expect(lines).not.toContain("https://example.com/59");
  expect(lines).toContain("8 more links");

  component.handleInput("Z");
  expect(selected).toEqual(["https://example.com/51"]);
});
