import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import { DepositPlannerPage } from "./DepositPlannerPage";

describe("DepositPlannerPage", () => {
  it("renders its header before data loads", () => {
    const html = renderToString(<DepositPlannerPage />);
    expect(html).toContain("Deposit planner");
  });
});
