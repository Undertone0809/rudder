import type { AgentRuntimeEnvironmentTestResult } from "@rudderhq/shared";
import { AdapterEnvironmentResult as EnvironmentResult } from "./AgentConfigForm.environment";

export function AdapterEnvironmentResult({ result }: { result: AgentRuntimeEnvironmentTestResult }) {
  return <EnvironmentResult result={result} compact />;
}
