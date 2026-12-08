FROM python:3.11-slim

# WITH_OLLAMA=1 (default, the HuggingFace Space): Ollama is installed and runs
# inside this container. The Mundorum platform builds with WITH_OLLAMA=0 and
# reaches the host's Ollama at OLLAMA_BASE_URL (docker-compose.yml there).
# The build context is always this project's root, on HF and in the platform.
ARG WITH_OLLAMA=1
ENV WITH_OLLAMA=${WITH_OLLAMA}

WORKDIR /app

# Install system dependencies including zstd for Ollama and swi-prolog
RUN apt-get update && apt-get install -y \
    curl \
    zstd \
    swi-prolog \
    && rm -rf /var/lib/apt/lists/*

# Install Ollama (HuggingFace image only)
RUN if [ "$WITH_OLLAMA" = "1" ]; then curl -fsSL https://ollama.ai/install.sh | sh; fi

# Copy requirements first for better caching
COPY requirements.txt .

# Install Python dependencies
RUN pip install --no-cache-dir -r requirements.txt

# Copy application files
COPY server.py .
COPY database.py .
COPY db_extensions.py .
COPY embeddings.py .
COPY parser.py .
COPY llm_gateway.py .
COPY documents.py .
COPY default_models.json .
COPY static/ ./static/
COPY data/ ./data/
# API keys for external models are NOT copied: on HuggingFace Spaces set them
# as Space secrets (GROQ_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY); with
# Docker, mount secrets/ read-only at /run/secrets. See secrets/README.md.

# Create directory for Ollama models (unused without WITH_OLLAMA)
RUN mkdir -p /root/.ollama

# Expose port (HuggingFace uses 7860)
EXPOSE 7860

# Set environment variables
ENV OLLAMA_HOST=0.0.0.0:11434
ENV PYTHONUNBUFFERED=1

# Entry point: starts Ollama and pulls its models only when WITH_OLLAMA=1.
COPY start.sh .
RUN chmod +x /app/start.sh
CMD ["/app/start.sh"]
