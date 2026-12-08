#!/bin/bash
# Container entry point (see Dockerfile).
#   WITH_OLLAMA=1 (HuggingFace Space): start Ollama inside the container and
#                 pull the internal models of default_models.json (keep the
#                 two lists in step).
#   WITH_OLLAMA=0 (Mundorum platform): Ollama runs elsewhere, at OLLAMA_BASE_URL.
# NER models download through transformers on first use.
set -e

if [ "${WITH_OLLAMA:-1}" = "1" ]; then
  echo "Starting Ollama server..."
  ollama serve &

  echo "Waiting for Ollama to be ready..."
  sleep 10

  echo "Pulling phi4-mini model..."
  ollama pull phi4-mini

  echo "Pulling MedGemma model..."
  ollama pull MedAIBase/MedGemma1.5:4b

  echo "Pulling DeepSeek Coder model..."
  ollama pull deepseek-coder:1.3b

  echo "Models ready!"
else
  echo "Using the Ollama server at ${OLLAMA_BASE_URL:-http://localhost:11434}"
fi

echo "Starting FastAPI server..."
exec uvicorn server:app --host 0.0.0.0 --port 7860
