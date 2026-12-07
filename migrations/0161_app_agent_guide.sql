-- App MCP instructions and prompts from the app's repo (#720). Declared in an app's mcp.json
-- (`instructions`: Markdown; `prompts`: [{ name, description, arguments?, body }]), validated and
-- replaced with its tools at registration like app_embed (0116) and app_isolation (0117). Read by
-- the MCP worker on /mcp/apps/<id> for `initialize.instructions`, prompts/list, prompts/get and
-- the get_app_instructions tool. No row means the app serves no guide. Additive only.
CREATE TABLE IF NOT EXISTS app_agent_guide (
  app_id       TEXT PRIMARY KEY,
  instructions TEXT,
  prompts      TEXT NOT NULL DEFAULT '[]',
  created_at   INTEGER NOT NULL
);
