use super::{Snapshot, visible};
use crate::{Api, App, Error};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, types::Json as DbJson};
use std::{collections::BTreeSet, time::Duration};
use subtle::ConstantTimeEq;

fn hex(raw: &str, n: usize) -> bool {
    raw.len() == n
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn inline_ids(text: &str) -> Vec<String> {
    text.match_indices("/image/")
        .filter_map(|(i, _)| {
            let rest = &text[i + 7..];
            let id = rest.get(..40)?;
            (hex(id, 40)
                && !rest
                    .as_bytes()
                    .get(40)
                    .is_some_and(|b| b.is_ascii_hexdigit()))
            .then(|| id.to_owned())
        })
        .collect()
}
fn authorize(app: &App, headers: &HeaderMap) -> Api<()> {
    let key = app.sync_read_key.as_ref().ok_or(Error::UNAUTHORIZED)?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(Error::UNAUTHORIZED)?;
    if !bool::from(
        Sha256::digest(key.as_bytes())
            .as_slice()
            .ct_eq(Sha256::digest(token.as_bytes()).as_slice()),
    ) {
        return Err(Error::UNAUTHORIZED);
    }
    Ok(())
}
async fn load(app: &App, draft: i64, level: i64, version: Option<i64>) -> Api<(i64, Snapshot)> {
    if draft <= 0 || level <= 0 || version.is_some_and(|v| v <= 0) {
        return Err(Error::NOT_FOUND);
    }
    let (version,DbJson(snapshot))=sqlx::query_as::<_,(i64,DbJson<Snapshot>)>("SELECT r.id,r.snapshot FROM releases r JOIN drafts d ON d.id=r.draft_id WHERE d.id=$1 AND d.private_publication AND d.deleted_at IS NULL AND ($2::bigint IS NULL OR r.id=$2) ORDER BY r.id DESC LIMIT 1").bind(draft).bind(version).fetch_optional(&app.db).await?.ok_or(Error::NOT_FOUND)?;
    if !snapshot.levels.iter().any(|l| l.id == level && !l.archived) {
        return Err(Error::NOT_FOUND);
    }
    Ok((version, snapshot))
}
fn assets(snapshot: &Snapshot, level: i64) -> BTreeSet<String> {
    let Some(selected) = snapshot
        .levels
        .iter()
        .find(|l| l.id == level && !l.archived)
    else {
        return BTreeSet::new();
    };
    let mut ids = BTreeSet::new();
    if let Some(i) = &snapshot.introduction {
        ids.extend(inline_ids(&i.text));
        if let Some(id) = &i.image {
            ids.insert(id.clone());
        }
    }
    for step in visible(&snapshot.steps, &snapshot.levels, selected) {
        ids.extend(inline_ids(&step.body));
        if let Some(id) = &step.image {
            ids.insert(id.clone());
        }
    }
    ids
}
async fn manifest(app: &App, draft: i64, level: i64, version: Option<i64>) -> Api<Response> {
    let (version, snapshot) = load(app, draft, level, version).await?;
    let selected = snapshot
        .levels
        .iter()
        .find(|l| l.id == level && !l.archived)
        .ok_or(Error::NOT_FOUND)?;
    let mut metadata = Vec::new();
    for id in assets(&snapshot, level) {
        if !hex(&id, 40) {
            return Err(Error::BAD);
        }
        let data: Vec<u8> = sqlx::query_scalar("SELECT content FROM images WHERE id=$1")
            .bind(&id)
            .fetch_optional(&app.db)
            .await?
            .ok_or(Error::NOT_FOUND)?;
        if data.is_empty() || data.len() > 10 * 1024 * 1024 {
            return Err(Error::BAD);
        }
        metadata.push(json!({"id":id,"mime":"image/webp","size_bytes":data.len().to_string(),"sha256":format!("{:x}",Sha256::digest(&data))}));
    }
    let output = json!({"external_instruction_id":format!("{draft}:{level}"),"version":version.to_string(),"title":snapshot.title,"level":{"id":level.to_string(),"name":selected.name},"grouped":snapshot.grouped,"introduction":snapshot.introduction,"steps":visible(&snapshot.steps,&snapshot.levels,selected).into_iter().map(|s|json!({"id":s.id,"title":s.title,"body":s.body,"level_id":s.level.to_string(),"image":s.image})).collect::<Vec<_>>(),"assets":metadata});
    let mut res = Json(output).into_response();
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(res)
}
async fn latest(
    State(app): State<App>,
    headers: HeaderMap,
    Path((draft, level)): Path<(i64, i64)>,
) -> Api<Response> {
    authorize(&app, &headers)?;
    manifest(&app, draft, level, None).await
}
async fn release(
    State(app): State<App>,
    headers: HeaderMap,
    Path((draft, level, version)): Path<(i64, i64, i64)>,
) -> Api<Response> {
    authorize(&app, &headers)?;
    manifest(&app, draft, level, Some(version)).await
}
async fn asset(
    State(app): State<App>,
    headers: HeaderMap,
    Path((draft, level, version, id)): Path<(i64, i64, i64, String)>,
) -> Api<Response> {
    authorize(&app, &headers)?;
    if !hex(&id, 40) {
        return Err(Error::NOT_FOUND);
    }
    let (_, snapshot) = load(&app, draft, level, Some(version)).await?;
    if !assets(&snapshot, level).contains(&id) {
        return Err(Error::NOT_FOUND);
    }
    let data: Vec<u8> = sqlx::query_scalar("SELECT content FROM images WHERE id=$1")
        .bind(id)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Error::NOT_FOUND)?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/webp"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        data,
    )
        .into_response())
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/instructions/{draft}/{level}/latest", get(latest))
        .route(
            "/instructions/{draft}/{level}/releases/{version}",
            get(release),
        )
        .route(
            "/instructions/{draft}/{level}/releases/{version}/assets/{id}",
            get(asset),
        )
}
pub async fn worker(db: PgPool, base: String, key: String) {
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(80))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return;
    };
    let url = format!(
        "{}/internal/v1/instructions/published",
        base.trim_end_matches('/')
    );
    let mut interval = tokio::time::interval(Duration::from_secs(5));
    loop {
        interval.tick().await;
        let Ok(rows)=sqlx::query_as::<_,(String,i64,i32)>("SELECT external_instruction_id,version,attempts FROM sync_outbox WHERE sent_at IS NULL AND next_attempt<=now() ORDER BY next_attempt,version LIMIT 16").fetch_all(&db).await else{continue;};
        for (external, version, attempts) in rows {
            let result = client
                .post(&url)
                .bearer_auth(&key)
                .json(&json!({"external_instruction_id":external,"version":version.to_string()}))
                .send()
                .await;
            if result.is_ok_and(|r| r.status().is_success()) {
                let _=sqlx::query("UPDATE sync_outbox SET sent_at=now() WHERE external_instruction_id=$1 AND version=$2").bind(&external).bind(version).execute(&db).await;
            } else {
                let base = match attempts {
                    0 => 5,
                    1 => 15,
                    2 => 60,
                    _ => 600,
                };
                let jitter = (std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .subsec_millis()
                    % 5) as i32;
                let _=sqlx::query("UPDATE sync_outbox SET attempts=attempts+1,next_attempt=now()+make_interval(secs=>$3::double precision) WHERE external_instruction_id=$1 AND version=$2").bind(&external).bind(version).bind(base+jitter).execute(&db).await;
            }
        }
    }
}
