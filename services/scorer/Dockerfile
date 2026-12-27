FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --no-compile -r requirements.txt && useradd --uid 65532 --no-create-home scorer
COPY *.py ./
COPY gen/ gen/
COPY models/ models/
RUN python -m compileall -q .
USER 65532
ENV PYTHONUNBUFFERED=1 OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
EXPOSE 9100
CMD ["python", "main.py"]
