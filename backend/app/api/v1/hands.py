"""
Elsyia Hands API — talk, it clicks.

Drives the vendored Freefall engine (MIT, see
backend/vendor/freefall/NOTICE-ELSYIA.md) as Elsyia's hands.
Dry-run by default; live input injection is an explicit per-task opt-in.
"""

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.core import get_settings
from app.services.hands import get_hands_engine

router = APIRouter()


class HandsTaskRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=2000)
    # Live mode injects real mouse/keyboard input. It is never the
    # default and must be set explicitly for each task.
    live: bool = False


@router.get("/status")
async def hands_status():
    return get_hands_engine().status(get_settings())


@router.post("/task")
async def start_task(req: HandsTaskRequest):
    try:
        task = get_hands_engine().start(req.text, req.live, get_settings())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return task.to_dict()


@router.get("/task/{task_id}")
async def get_task(task_id: str):
    task = get_hands_engine().get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="No such Hands task")
    return task.to_dict()


@router.post("/stop")
async def stop_task():
    task = get_hands_engine().stop()
    return {"stopped": bool(task and task.status == "stopped"),
            "task": task.to_dict() if task else None}
