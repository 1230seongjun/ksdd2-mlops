"""주기적 재학습: 학습은 trainer 가 하고, 여기서는 순서대로 시키고 끝날 때까지 지켜본다. 운영 모델(@champion) 승격은 하지 않는다."""
import json, os, time, urllib.error, urllib.request
from datetime import datetime, timedelta, timezone
import pendulum
from airflow.sdk import dag, get_current_context, task
from airflow.sdk.exceptions import AirflowFailException
from airflow.timetables.trigger import CronTriggerTimetable

TRAINER = os.environ.get("TRAINER_URL", "http://trainer:8100")
POLL = int(os.environ.get("TRAINER_POLL_SECONDS", "30"))
LOST = 600   # trainer 가 이 시간(초) 넘게 응답하지 않으면 이번 시도를 실패로 본다
ACTIVE = ("queued", "running", "stopping")

def call(path, payload=None):
    headers = {"Authorization": f"Bearer {os.environ.get('GPU_TRAINING_TOKEN', '')}", "Content-Type": "application/json"}
    request = urllib.request.Request(TRAINER + path, headers=headers, data=json.dumps(payload).encode() if payload else None)
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)

def submitted_at(job):
    return datetime.strptime(job["job_id"][:20], "%Y%m%d%H%M%S%f").replace(tzinfo=timezone.utc)

def find_or_start(model, since):
    """이번 실행에서 이미 시킨 학습이 있으면 그것을 쓰고(Airflow 가 죽었다 살아난 경우), 없으면 새로 시킨다. 다른 학습이 돌고 있으면 기다린다."""
    while True:
        for job in call("/jobs"):
            if job["model"] == model and job["register_model"] and submitted_at(job) >= since and job["status"] in (*ACTIVE, "succeeded"):
                print(f"이미 시킨 학습을 이어서 봄: {job['job_id']}", flush=True)
                return job
        try:
            job = call("/jobs", {"model": model, "register_model": True})
            print(f"학습 시작: {job['job_id']}", flush=True)
            return job
        except urllib.error.HTTPError as error:
            if error.code != 409:
                raise
            print("다른 학습이 도는 중이라 기다림", flush=True)
            time.sleep(POLL)

@dag(schedule=CronTriggerTimetable("0 12 * * 6", timezone="Asia/Seoul"),
     start_date=pendulum.datetime(2026, 12, 20, tz="Asia/Seoul"), catchup=False, max_active_runs=1, tags=["재학습"])
def scheduled_retrain():
    @task(retries=5, retry_delay=timedelta(seconds=10))
    def check_trainer():
        call("/health")

    @task(retries=2, retry_delay=timedelta(seconds=10))
    def train(model):
        job = find_or_start(model, get_current_context()["dag_run"].start_date)
        answered = time.monotonic()
        while job["status"] in ACTIVE:
            time.sleep(POLL)
            try:
                job = call(f"/jobs/{job['job_id']}")
                answered = time.monotonic()
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    raise RuntimeError("trainer 가 다시 떠서 학습 기록이 사라짐. 다시 시도한다") from None
                raise
            except OSError as error:
                print(f"trainer 응답 없음: {error}", flush=True)
                if time.monotonic() - answered > LOST:
                    raise
        if job["status"] == "cancelled":
            raise AirflowFailException("사람이 학습을 중단해서 다시 시도하지 않음")
        if job["status"] != "succeeded":
            raise RuntimeError(f"{model} 학습 {job['status']}")
        return job

    @task
    def summary(anomaly, classifier):
        for job in (anomaly, classifier):
            print(job["model"], job["registration_status"], job["registered_model_version"], flush=True)

    ready = check_trainer()
    anomaly = train.override(task_id="train_anomaly")("anomaly")
    classifier = train.override(task_id="train_classifier")("classifier")
    ready >> anomaly >> classifier
    summary(anomaly, classifier)
scheduled_retrain()
