# secrets/

API keys for external models, one file per provider, containing only the key
(same convention as the Mundorum platform's LLM gateway):

    secrets/groq_api_key
    secrets/openrouter_api_key
    secrets/mistral_api_key

Everything in this folder except this README is gitignored, and the
Dockerfile never copies it. The server (`llm_gateway.py`) looks for a key in
this order:

1. `<PROVIDER>_API_KEY_FILE`: an explicit path
2. `<LLM_SECRETS_DIR>/<provider>_api_key`: `LLM_SECRETS_DIR` defaults to
   `/run/secrets` when it exists (mount this folder there, read-only, in
   Docker), otherwise to this folder
3. `<PROVIDER>_API_KEY` environment variable: the way HuggingFace Spaces
   exposes its "secrets"

Keys never reach the browser: it only learns whether a provider has one.

Note: anyone who can open the app can run external models with these keys.
Only configure keys on deployments whose users you trust with the credit.
