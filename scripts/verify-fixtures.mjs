export async function remember(client, memory) {
  const { state, ...args } = memory;
  const created = await client.callTool({ name: "remember", arguments: args });
  if (state === "promoted") {
    const id = textContent(created).match(/Recorded \w+ memory: (\S+)/)?.[1];
    if (!id) throw new Error("remember helper could not parse memory id for promotion.");
    await client.callTool({ name: "validate_memory", arguments: { id, reason: "Verification fixture validated this seed." } });
    await client.callTool({ name: "promote_memory", arguments: { id, reason: "Verification fixture promoted this seed." } });
  }
}

export function textContent(result) {
  return (result.content ?? []).map((item) => item.text ?? "").join("\n");
}
