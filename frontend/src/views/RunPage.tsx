import { PageShell } from "../components/PageHeader";
import { LegacyUrlNotice } from "../components/LegacyUrlNotice";
import { RunDetail } from "./RunDetail";

export function RunPage(): React.JSX.Element {
  return (
    <PageShell variant="wide">
      <LegacyUrlNotice />
      <RunDetail />
    </PageShell>
  );
}
