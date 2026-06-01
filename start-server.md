# Starting Server

## Ollama

With restricted GPU:
~~~bash
OLLAMA_CONTEXT_LENGTH=2048 ./ollama serve
~~~

With CPU
~~~bash
CUDA_VISIBLE_DEVICES=-1 ROCR_VISIBLE_DEVICES=-1 ./ollama serve
~~~

## FastAPI

~~~bash
source .venv/bin/activate
uvicorn server:app --host 0.0.0.0 --port 7860 --reload
~~~