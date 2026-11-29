FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY steward_bot ./steward_bot
CMD ["python", "-m", "steward_bot.main"]
