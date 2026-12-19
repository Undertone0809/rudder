import { renderLocalConfigFields } from "../native-profile-field";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function OpenCodeLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return renderLocalConfigFields(props);
}
