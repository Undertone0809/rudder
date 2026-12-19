import { renderLocalConfigFields } from "../native-profile-field";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function PiLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return renderLocalConfigFields(props);
}
