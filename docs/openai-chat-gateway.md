# OpenAI Chat Completions through a local gateway

The Claude Agent SDK still uses Messages for sessions and tools. To run Chat Completions models, deploy a private translator such as LiteLLM with a Messages endpoint. Configure its OpenAI upstream with the same gateway base as `ANTHROPIC_BASE_URL`, appending `/v1` once, and supply the upstream key to the translator. Keep its port private and require a separate bridge token. For example, a LiteLLM model entry can map `model_name: "*"` to `model: "openai/*"` with `api_base: os.environ/OPENAI_API_BASE` and `api_key: os.environ/OPENAI_API_KEY`.

In LiteLLM, explicitly set `litellm_settings.use_chat_completions_url_for_anthropic_messages: true` to route Messages to Chat Completions. Without this setting, some versions use the Responses endpoint. Set `litellm_settings.drop_params: true` for unsupported optional parameters and `router_settings.num_retries: 0` to avoid additional proxy retries. Configure the proxy master key separately from the upstream API key.

Set these variables on CC Bot and restart:

- `CC_BOT_OPENAI_MODEL` sets the default model for roles without explicit selections.
- `CC_BOT_OPENAI_BRIDGE_URL` points to the translator base, e.g. `http://cc-openai:4000` on a private Docker network.
- `CC_BOT_OPENAI_BRIDGE_TOKEN` authenticates the SDK to that translator.

The model catalog shows the upstream URL for the deployment-managed `openai-chat` route. Add model IDs there and select them per role. The original `claude` route remains selectable. To disable the bridge, first move any roles explicitly assigned to `openai-chat` to another route. Remove the three bridge variables and restart. Unassigned roles use the original Claude default. The inactive route disappears from the catalog and is omitted on the next settings save. Verify streaming and tool use before switching models. The CLI probe uses the Work role settings.
