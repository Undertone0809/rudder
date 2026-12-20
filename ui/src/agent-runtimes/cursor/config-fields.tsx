import { renderLocalConfigFields } from "../native-profile-field";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function CursorLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return renderLocalConfigFields(props);
}
