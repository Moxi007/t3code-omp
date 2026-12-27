import "~/index.css";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { TooltipProvider } from "../ui/tooltip";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { SubagentPanelRow } from "./ThreadSubagentsPanel";

it("renders native task title, role, assignment, progress and settled result without native title attributes", async () => {
  const ohMyPiDriver = ProviderDriverKind.make("ohMyPi");
  const ohMyPiInstance = ProviderInstanceId.make("ohMyPi");

  await using screen = await render(
    <TooltipProvider>
      <div className="w-80">
        <SubagentPanelRow
          rowId="omp-check-usage-thread"
          depth={0}
          avatar={<span aria-hidden className="size-6 shrink-0 rounded-full bg-muted" />}
          title="CheckUsage"
          role="scout"
          prompt="Check quota window resets"
          result={null}
          active
          failed={false}
          modelLabel={null}
          branchLabel={null}
          preview="grep"
          triggerProps={{ onClick: () => {} }}
          tooltip={
            <ThreadHoverCardPopup side="left">
              <SubagentTooltipContent
                title="CheckUsage"
                agentRole="scout"
                prompt="Check quota window resets"
                model={null}
                providerInstanceId={ohMyPiInstance}
                origin="provider_native"
                driver={ohMyPiDriver}
                status="running"
                result={null}
                progress="grep"
              />
            </ThreadHoverCardPopup>
          }
        />
        <SubagentPanelRow
          rowId="omp-find-routes-thread"
          depth={0}
          avatar={<span aria-hidden className="size-6 shrink-0 rounded-full bg-muted" />}
          title="FindRoutes"
          role="scout"
          prompt="Find the router"
          result="Found 3 routes"
          active={false}
          failed={false}
          modelLabel={null}
          branchLabel={null}
          preview="Found 3 routes"
        />
        <SubagentPanelRow
          rowId="omp-audit-cache-thread"
          depth={0}
          avatar={<span aria-hidden className="size-6 shrink-0 rounded-full bg-muted" />}
          title="AuditCache"
          role="scout"
          prompt="Check cache invalidation"
          result={null}
          active={false}
          failed={false}
          modelLabel={null}
          branchLabel={null}
          preview="read"
        />
      </div>
    </TooltipProvider>,
    { router: false },
  );

  const runningRow = document.querySelector('[data-subagent-panel-row="omp-check-usage-thread"]');
  expect(runningRow).not.toBeNull();
  expect(runningRow?.textContent).toContain("CheckUsage");
  expect(runningRow?.textContent).toContain("scout");
  expect(runningRow?.textContent).toContain("Check quota window resets");
  expect(runningRow?.textContent).toContain("· grep");
  expect(runningRow?.querySelector("[title]")).toBeNull();

  await screen.getByRole("button", { name: /CheckUsage/ }).hover();
  await vi.waitFor(() => {
    const popup = document.querySelector("[data-slot='tooltip-popup']");
    expect(popup?.textContent).toContain("CheckUsage");
    expect(popup?.textContent).toContain("scout");
    expect(popup?.textContent).toContain("Check quota window resets");
    expect(popup?.textContent).toContain("grep");
  });

  const completedWithResult = document.querySelector(
    '[data-subagent-panel-row="omp-find-routes-thread"]',
  );
  expect(completedWithResult).not.toBeNull();
  expect(completedWithResult?.textContent).toContain("FindRoutes");
  expect(completedWithResult?.textContent).toContain("scout");
  expect(completedWithResult?.textContent).toContain("Found 3 routes");
  expect(completedWithResult?.textContent).not.toContain("Find the router");

  const completedWithoutResult = document.querySelector(
    '[data-subagent-panel-row="omp-audit-cache-thread"]',
  );
  expect(completedWithoutResult).not.toBeNull();
  expect(completedWithoutResult?.textContent).toContain("AuditCache");
  expect(completedWithoutResult?.textContent).toContain("scout");
  expect(completedWithoutResult?.textContent).toContain("Check cache invalidation");
  expect(completedWithoutResult?.textContent).toContain("· read");
});
