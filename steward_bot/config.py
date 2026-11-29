from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Все секреты и параметры берутся из переменных окружения (или .env)."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    bot_token: str = ""
    database_url: str = "postgresql+asyncpg://steward:steward@db:5432/steward"
    # Telegram ID сотрудников сети через запятую: ADMIN_IDS=111,222
    admin_ids: str = ""
    # Сколько секунд заявка ждёт в чате одного обменника
    offer_timeout_sec: int = 180
    # Через сколько минут после выдачи реквизитов заявка без чека просрочена
    receipt_timeout_min: int = 30
    # Допуск по сумме в чеке, рублей (0 = точное совпадение)
    amount_tolerance_rub: str = "0"
    # Как часто фоновый цикл проверяет таймеры, секунд
    tick_sec: int = 5

    @property
    def admin_id_set(self) -> set[int]:
        return {int(x) for x in self.admin_ids.replace(" ", "").split(",") if x}


settings = Settings()
