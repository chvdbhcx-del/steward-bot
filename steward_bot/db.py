from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from .models import Base


def make_sessionmaker(url: str) -> async_sessionmaker[AsyncSession]:
    engine = create_async_engine(url, pool_pre_ping=True)
    return async_sessionmaker(engine, expire_on_commit=False)


async def create_schema(sm: async_sessionmaker[AsyncSession]) -> None:
    """Создаёт таблицы, если их нет. Для изменений схемы позже подключить Alembic."""
    async with sm.kw["bind"].begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
