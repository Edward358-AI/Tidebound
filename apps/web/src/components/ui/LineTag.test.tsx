// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { LineTag } from "./LineTag";

describe("LineTag", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders known rail lines as solid colored indicators with the line name", () => {
    const { container } = render(
      <>
        <LineTag lineId="red" variant="full" />
        <LineTag lineId="yellow" variant="bar" />
        <LineTag lineId="yellow" variant="edge" />
      </>,
    );

    expect(screen.getByText("Red")).toBeTruthy();
    const bar = screen.getByRole("img", { name: "Yellow line" });
    expect(bar.getAttribute("title")).toBe("Yellow");
    expect(bar.style.backgroundColor).toContain("var(--line-yellow");
    expect(bar.className).not.toContain("barBus");

    const edge = screen.getByLabelText("Yellow line", { selector: "span:not([role='img'])" });
    expect(edge.style.backgroundColor).toContain("var(--line-yellow");
    expect(edge.className).not.toContain("edgeBus");
    expect(container.textContent).not.toContain("Bus bridge");
  });

  it("renders kind === 'bus' routes as dashed Bus bridge indicators", () => {
    render(
      <>
        <LineTag lineId="bridgea" variant="full" />
        <LineTag lineId="bridgeb" variant="bar" />
        <LineTag lineId="bridgea" variant="edge" />
      </>,
    );

    expect(screen.getByText("Bus bridge")).toBeTruthy();
    const busBar = screen.getByRole("img", { name: "Bus bridge line" });
    expect(busBar.className).toContain("barBus");
    expect(busBar.style.backgroundColor).toBe("");

    const busEdge = screen.getByLabelText("Bus bridge line", {
      selector: "span:not([role='img'])",
    });
    expect(busEdge.className).toContain("edgeBus");
  });

  it("renders BART dynamic 'white' rail trains as solid neutral rail tags instead of Bus bridge", () => {
    render(
      <>
        <LineTag lineId="white" variant="full" />
        <LineTag lineId="white" variant="bar" />
        <LineTag lineId="white" variant="edge" />
      </>,
    );

    expect(screen.queryByText("Bus bridge")).toBeNull();
    expect(screen.getByText("Special")).toBeTruthy();

    const whiteBar = screen.getByRole("img", { name: "Special line" });
    expect(whiteBar.className).not.toContain("barBus");
    expect(whiteBar.style.backgroundColor).toBe("var(--text-2)");

    const whiteEdge = screen.getByLabelText("Special line", {
      selector: "span:not([role='img'])",
    });
    expect(whiteEdge.className).not.toContain("edgeBus");
    expect(whiteEdge.style.backgroundColor).toBe("var(--text-2)");
  });

  it("falls back cleanly for arbitrary unknown lineIds without mislabeling as Bus bridge", () => {
    render(<LineTag lineId="mystery-extra" variant="full" />);
    expect(screen.getByText("Special")).toBeTruthy();
    expect(screen.queryByText("Bus bridge")).toBeNull();
  });
});
