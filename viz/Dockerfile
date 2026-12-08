# Iceberg metadata visualizer: FastAPI + PyIceberg, writes through the Spark Thrift server
FROM python:3.11-slim

RUN pip install --no-cache-dir \
        "fastapi==0.115.6" \
        "uvicorn==0.32.1" \
        "pyiceberg[pyarrow]==0.7.1" \
        "pyarrow==17.0.0" \
        "pyhive[hive_pure_sasl]==0.7.0"

WORKDIR /app
COPY app/ /app/

EXPOSE 8050
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8050"]
