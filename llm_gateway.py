"""
External LLM gateway over OpenAI-compatible chat-completion APIs.

Mirrors the Mundorum platform's gateway (platform/server/llm/gateway.py, used
by VP Studio) so the two stay easy to merge:

- One registry of providers (PROVIDERS). Every provider speaks the OpenAI
  chat-completions protocol, so a single client covers all of them by
  switching base_url. Adding one is one entry.
- API keys are read from files, never from the browser, a config or a
  request. Lookup order (same as the platform):
    1. <PROVIDER>_API_KEY_FILE        explicit path
    2. <secrets_dir>/<provider>_api_key
       secrets_dir = $LLM_SECRETS_DIR, else /run/secrets if it exists,
       else ./secrets next to this file
    3. <PROVIDER>_API_KEY env var     dev convenience (and how HuggingFace
       Spaces exposes its "secrets")
- Keys never leave the server: the browser only learns whether a provider
  is configured (see configured_providers()).

Pure Python, no FastAPI imports. Uses httpx (async) instead of the openai
SDK to avoid an extra dependency; the request/response shapes are the
standard chat-completions ones.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping, Optional

import httpx


@dataclass(frozen=True)
class ProviderSpec:
    name: str
    label: str
    base_url: str
    # Parameters the provider rejects; dropped before the call.
    unsupported_params: frozenset = frozenset()
    # OpenAI parameter name -> provider's own name.
    renamed_params: Mapping[str, str] = field(default_factory=dict)
    # Send attribution headers (OpenRouter).
    attribution_headers: bool = False


PROVIDERS: dict[str, ProviderSpec] = {
    'groq': ProviderSpec(
        name='groq',
        label='Groq',
        base_url='https://api.groq.com/openai/v1',
        unsupported_params=frozenset({'logprobs', 'top_logprobs', 'logit_bias'}),
    ),
    'openrouter': ProviderSpec(
        name='openrouter',
        label='OpenRouter',
        base_url='https://openrouter.ai/api/v1',
        attribution_headers=True,
    ),
    'mistral': ProviderSpec(
        name='mistral',
        label='Mistral',
        base_url='https://api.mistral.ai/v1',
        unsupported_params=frozenset({'logprobs', 'top_logprobs', 'logit_bias', 'user'}),
        renamed_params={'seed': 'random_seed'},
    ),
}

APP_TITLE = 'Pub/Sub Multi-Agent System'


class LLMError(Exception):
    """Base class for gateway errors."""


class UnknownProvider(LLMError):
    pass


class ProviderNotConfigured(LLMError):
    """No API key found for the provider."""


def default_secrets_dir(environ: Mapping[str, str] = os.environ) -> Path:
    explicit = environ.get('LLM_SECRETS_DIR', '').strip()
    if explicit:
        return Path(explicit)
    docker = Path('/run/secrets')
    if docker.is_dir():
        return docker
    return Path(__file__).resolve().parent / 'secrets'


def get_spec(provider: str) -> ProviderSpec:
    try:
        return PROVIDERS[provider]
    except KeyError:
        raise UnknownProvider(
            f'Unknown LLM provider {provider!r}; known: {", ".join(PROVIDERS)}'
        ) from None


def locate_api_key(
    provider: str,
    secrets_dir: Optional[str | Path] = None,
    environ: Mapping[str, str] = os.environ,
) -> tuple[Optional[str], str]:
    """Return (key, source description). key is None if not configured.

    The source names where the key came from (a path or an env var name);
    it is safe to log. The key itself never is.
    """
    upper = provider.upper()
    if secrets_dir is None:
        secrets_dir = default_secrets_dir(environ)
    explicit = environ.get(f'{upper}_API_KEY_FILE', '')
    candidates = [Path(explicit)] if explicit else []
    candidates.append(Path(secrets_dir) / f'{provider}_api_key')
    for path in candidates:
        try:
            key = path.read_text(encoding='utf-8').strip()
        except OSError:
            continue
        if key:
            return key, str(path)
    key = environ.get(f'{upper}_API_KEY', '').strip()
    if key:
        return key, f'${upper}_API_KEY'
    return None, ''


def configured_providers(environ: Mapping[str, str] = os.environ) -> list[dict]:
    """Provider list for the browser: name, label and whether a key exists."""
    secrets_dir = default_secrets_dir(environ)
    return [
        {
            'name': spec.name,
            'label': spec.label,
            'configured': locate_api_key(spec.name, secrets_dir, environ)[0] is not None,
        }
        for spec in PROVIDERS.values()
    ]


def _params(spec: ProviderSpec, params: Mapping[str, object]) -> dict:
    out = {}
    for key, value in params.items():
        if value is None or key in spec.unsupported_params:
            continue
        out[spec.renamed_params.get(key, key)] = value
    return out


async def chat(
    provider: str,
    model: str,
    messages: list[Mapping[str, str]],
    *,
    timeout: Optional[float] = None,
    **params,
) -> str:
    """Send one chat-completion request and return the reply text."""
    spec = get_spec(provider)
    key, _source = locate_api_key(provider)
    if not key:
        raise ProviderNotConfigured(
            f'No API key for {spec.label}: put it in '
            f'{default_secrets_dir() / f"{provider}_api_key"} '
            f'(or set {provider.upper()}_API_KEY_FILE / {provider.upper()}_API_KEY).'
        )
    if not model:
        raise LLMError(f'No model given for {spec.label}.')

    headers = {'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'}
    if spec.attribution_headers:
        app_url = os.environ.get('LLM_APP_URL', '')
        if app_url:
            headers['HTTP-Referer'] = app_url
        headers['X-Title'] = APP_TITLE

    if timeout is None:
        timeout = float(os.environ.get('LLM_TIMEOUT_SECONDS', '120'))
    params.setdefault('max_tokens', int(os.environ.get('LLM_MAX_TOKENS', '2048')))
    body = {'model': model, 'messages': list(messages), **_params(spec, params)}

    async with httpx.AsyncClient(timeout=timeout) as client:
        response = await client.post(f'{spec.base_url}/chat/completions', headers=headers, json=body)
    if response.status_code >= 400:
        # Provider error bodies describe the problem (bad model id, quota...);
        # they never echo the key.
        detail = response.text[:500]
        raise LLMError(f'{spec.label} returned HTTP {response.status_code}: {detail}')
    data = response.json()
    choices = data.get('choices') or []
    if not choices:
        return ''
    return (choices[0].get('message') or {}).get('content') or ''
