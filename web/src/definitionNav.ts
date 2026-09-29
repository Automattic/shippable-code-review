import { apiUrl } from "./apiUrl";
export {
  isProgrammingLanguage,
  type DefinitionClickTarget,
  type DefinitionLocation,
  type DefinitionRequest,
  type DefinitionResponse,
} from "./definitionTypes";
import type { DefinitionRequest, DefinitionResponse } from "./definitionTypes";

export async function fetchDefinition(
  req: DefinitionRequest,
): Promise<DefinitionResponse> {
  const res = await fetch(await apiUrl("/api/definition"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  const json = (await res.json()) as DefinitionResponse | { error: string };
  if (!res.ok && !("status" in json)) {
    throw new Error("error" in json ? json.error : `HTTP ${res.status}`);
  }
  if (!("status" in json)) {
    throw new Error(`invalid definition response (HTTP ${res.status})`);
  }
  return json;
}
