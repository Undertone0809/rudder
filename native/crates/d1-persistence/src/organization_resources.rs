use crate::agent_core::NativeAgentAuthorizer;
use crate::{
    COMMAND_KIND_ORGANIZATION_RESOURCE, CommittedMutation, OrganizationResourceCommand,
    OrganizationResourceCreateCommand, OrganizationResourceOperation, Outcome,
    PublicOrganizationResourceError, Receipt, ResultState, StoreError, transaction,
};
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

const RECEIPT_FORMAT: i32 = 1;

/// A new inline resource belongs to the same Rust creation transaction.
/// Provision after the canonical insert so the scope guard can validate it.
pub(crate) async fn provision_new_resource_state(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    resource_id: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO organization_resource_mutation_state
          (resource_id, org_id, owner, fence_epoch)
         VALUES ($1::uuid, $2::uuid, 'rust', 1)",
    )
    .bind(resource_id)
    .bind(organization_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum PatchField<T> {
    Unset,
    Set(T),
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ResourcePatch {
    name: Option<String>,
    kind: Option<String>,
    source_type: Option<String>,
    locator: Option<String>,
    description: PatchField<Option<String>>,
    metadata: PatchField<Option<Value>>,
}

#[derive(Clone, Debug)]
struct ResourceCreate {
    name: String,
    kind: String,
    source_type: String,
    locator: String,
    description: Option<String>,
    metadata: Option<Value>,
}

#[derive(Clone, Debug)]
struct ResourceRow {
    id: String,
    org_id: String,
    name: String,
    kind: String,
    source_type: String,
    locator: String,
    description: Option<String>,
    metadata: Option<Value>,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug)]
struct ResourceAuthority {
    owner: String,
    version: u64,
    fence_epoch: u64,
    fence_token: String,
}

pub(crate) async fn mutate(
    pool: &PgPool,
    command: OrganizationResourceCommand,
) -> Result<CommittedMutation, StoreError> {
    mutate_with_authorizer(pool, command, None).await
}

pub(crate) async fn mutate_public(
    pool: &PgPool,
    command: OrganizationResourceCommand,
    authorizer: &dyn NativeAgentAuthorizer,
) -> Result<CommittedMutation, PublicOrganizationResourceError> {
    mutate_with_authorizer(pool, command, Some(authorizer))
        .await
        .map_err(PublicOrganizationResourceError::from)
}

async fn mutate_with_authorizer(
    pool: &PgPool,
    command: OrganizationResourceCommand,
    authorizer: Option<&dyn NativeAgentAuthorizer>,
) -> Result<CommittedMutation, StoreError> {
    let organization_id = canonical_uuid(&command.organization_id)?;
    let resource_id = canonical_uuid(&command.resource_id)?;
    if command.actor_kind != "board" || command.actor_id.is_empty() {
        return Err(StoreError::Unauthorized);
    }
    validate_bounded_text(&command.actor_id, 256)?;
    validate_bounded_text(&command.idempotency_key, 256)?;
    let run_id = command.run_id.as_deref().map(canonical_uuid).transpose()?;
    let patch = match command.operation {
        OrganizationResourceOperation::Update => Some(ResourcePatch::parse(&command.data)?),
        OrganizationResourceOperation::Delete => {
            if command
                .data
                .as_object()
                .is_none_or(|object| !object.is_empty())
            {
                return Err(StoreError::InvalidResource);
            }
            None
        }
    };
    let fingerprint = command_fingerprint(
        &organization_id,
        &resource_id,
        &command.actor_id,
        run_id.as_deref(),
        &command.idempotency_key,
        command.operation,
        &command.data,
    )?;

    let mut tx = transaction::begin(pool).await?;
    let result = apply(
        &mut tx,
        &command,
        &organization_id,
        &resource_id,
        run_id.as_deref(),
        patch,
        &fingerprint,
        authorizer,
    )
    .await;
    transaction::finish(tx, result).await
}

pub(crate) async fn create_public(
    pool: &PgPool,
    command: OrganizationResourceCreateCommand,
    authorizer: &dyn NativeAgentAuthorizer,
) -> Result<CommittedMutation, PublicOrganizationResourceError> {
    let organization_id = canonical_uuid(&command.organization_id)?;
    if command.actor_kind != "board" || command.actor_id.is_empty() {
        return Err(StoreError::Unauthorized.into());
    }
    validate_bounded_text(&command.actor_id, 256)?;
    validate_bounded_text(&command.idempotency_key, 256)?;
    let input = ResourceCreate::parse(&command.data)?;
    let fingerprint = create_command_fingerprint(
        &organization_id,
        &command.actor_id,
        &command.idempotency_key,
        &input,
    )?;

    let mut tx = transaction::begin(pool).await?;
    let result = create_public_in_transaction(
        &mut tx,
        &command,
        &organization_id,
        &input,
        &fingerprint,
        authorizer,
    )
    .await;
    transaction::finish(tx, result).await.map_err(Into::into)
}

async fn create_public_in_transaction(
    tx: &mut transaction::Tx<'_>,
    command: &OrganizationResourceCreateCommand,
    organization_id: &str,
    input: &ResourceCreate,
    fingerprint: &str,
    authorizer: &dyn NativeAgentAuthorizer,
) -> Result<CommittedMutation, StoreError> {
    lock_organization(tx, organization_id).await?;
    crate::agent_core::revalidate_public_identity(tx, organization_id, authorizer).await?;
    let mutation = ResourceMutation {
        organization_id,
        actor_id: &command.actor_id,
        idempotency_key: &command.idempotency_key,
        run_id: None,
        fingerprint,
        operation: None,
    };
    if let Some(receipt) = mutation.replay(tx, None).await? {
        return Ok(receipt);
    }

    let existing_id = if input.source_type == "library" {
        sqlx::query_scalar::<_, String>(
            "SELECT id::text FROM organization_resources
             WHERE org_id=$1::uuid AND source_type='library' AND locator=$2
             ORDER BY created_at ASC,id ASC LIMIT 1 FOR UPDATE",
        )
        .bind(organization_id)
        .bind(&input.locator)
        .fetch_optional(&mut **tx)
        .await?
    } else {
        None
    };

    let resource_id = match existing_id {
        Some(id) => id,
        None => {
            let id = Uuid::new_v4().to_string();
            let metadata = input
                .metadata
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(|_| StoreError::InvalidResource)?;
            sqlx::query(
                "INSERT INTO organization_resources
                  (id,org_id,name,kind,source_type,locator,description,metadata)
                 VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::jsonb)",
            )
            .bind(&id)
            .bind(organization_id)
            .bind(&input.name)
            .bind(&input.kind)
            .bind(&input.source_type)
            .bind(&input.locator)
            .bind(&input.description)
            .bind(metadata)
            .execute(&mut **tx)
            .await?;
            sqlx::query(
                "INSERT INTO organization_resource_mutation_state
                  (resource_id,org_id,owner,mutation_version,fence_epoch)
                 VALUES ($1::uuid,$2::uuid,'rust',0,1)",
            )
            .bind(&id)
            .bind(organization_id)
            .execute(&mut **tx)
            .await?;
            id
        }
    };

    let authority = lock_resource_authority(tx, organization_id, &resource_id).await?;
    // Lock every attached Project fence before claiming the canonical row.
    // Node-owned Project ownership stays unchanged; the resource's own fence
    // prevents Node from changing its fields after this transaction commits.
    lock_attached_project_owners(tx, organization_id, &resource_id, false).await?;
    let current = load_resource(tx, organization_id, &resource_id)
        .await?
        .ok_or(StoreError::NotFound)?;
    let details = json!({"name": current.name, "kind": current.kind, "locator": current.locator});
    mutation
        .persist(
            tx,
            &resource_id,
            authority,
            resource_response(&current),
            "organization.resource.created",
            &details,
        )
        .await
}

#[allow(clippy::too_many_arguments)]
async fn apply(
    tx: &mut transaction::Tx<'_>,
    command: &OrganizationResourceCommand,
    organization_id: &str,
    resource_id: &str,
    run_id: Option<&str>,
    patch: Option<ResourcePatch>,
    fingerprint: &str,
    authorizer: Option<&dyn NativeAgentAuthorizer>,
) -> Result<CommittedMutation, StoreError> {
    lock_organization(tx, organization_id).await?;
    if let Some(authorizer) = authorizer {
        crate::agent_core::revalidate_public_identity(tx, organization_id, authorizer).await?;
    }
    let mutation = ResourceMutation {
        organization_id,
        actor_id: &command.actor_id,
        idempotency_key: &command.idempotency_key,
        run_id,
        fingerprint,
        operation: Some(command.operation),
    };
    if let Some(receipt) = mutation.replay(tx, Some(resource_id)).await? {
        return Ok(receipt);
    }

    let authority = lock_resource_authority(tx, organization_id, resource_id).await?;
    let rust_project_attached = lock_attached_project_owners(
        tx,
        organization_id,
        resource_id,
        command.operation == OrganizationResourceOperation::Delete,
    )
    .await?;
    if authority.owner != "rust" && authorizer.is_none() && !rust_project_attached {
        return Err(StoreError::NotOwned);
    }

    let current = load_resource(tx, organization_id, resource_id)
        .await?
        .ok_or(StoreError::NotFound)?;
    let (response, details, action) = match command.operation {
        OrganizationResourceOperation::Update => {
            let next = apply_update(
                tx,
                organization_id,
                resource_id,
                current,
                patch.ok_or(StoreError::InvalidInput)?,
            )
            .await?;
            (
                resource_response(&next),
                command.data.clone(),
                "organization.resource.updated",
            )
        }
        OrganizationResourceOperation::Delete => {
            let deleted = sqlx::query(
                "DELETE FROM organization_resources
                 WHERE id=$1::uuid AND org_id=$2::uuid",
            )
            .bind(resource_id)
            .bind(organization_id)
            .execute(&mut **tx)
            .await?;
            if deleted.rows_affected() != 1 {
                return Err(StoreError::NotFound);
            }
            (
                resource_response(&current),
                json!({ "name": current.name }),
                "organization.resource.deleted",
            )
        }
    };

    mutation
        .persist(tx, resource_id, authority, response, action, &details)
        .await
}

struct ResourceMutation<'a> {
    organization_id: &'a str,
    actor_id: &'a str,
    idempotency_key: &'a str,
    run_id: Option<&'a str>,
    fingerprint: &'a str,
    /// Creation chooses its ID inside this transaction. A replay recovers it
    /// from the original receipt even when a matching Library entry was reused.
    operation: Option<OrganizationResourceOperation>,
}

impl ResourceMutation<'_> {
    async fn persist(
        &self,
        tx: &mut transaction::Tx<'_>,
        resource_id: &str,
        authority: ResourceAuthority,
        response: Value,
        action: &str,
        details: &Value,
    ) -> Result<CommittedMutation, StoreError> {
        let organization_id = self.organization_id;
        let version = authority
            .version
            .checked_add(1)
            .ok_or(StoreError::VersionRange)?;
        let fence_epoch = if authority.owner == "rust" {
            authority.fence_epoch
        } else {
            authority
                .fence_epoch
                .checked_add(1)
                .ok_or(StoreError::VersionRange)?
        };
        let fenced = sqlx::query(
            "UPDATE organization_resource_mutation_state
             SET owner='rust', mutation_version=$4, fence_epoch=$5,
                 fence_token=CASE WHEN owner <> 'rust' THEN gen_random_uuid() ELSE fence_token END,
                 updated_at=now()
             WHERE resource_id=$1::uuid AND org_id=$2::uuid AND owner=$3
               AND mutation_version=$6 AND fence_epoch=$7 AND fence_token=$8::uuid",
        )
        .bind(resource_id)
        .bind(organization_id)
        .bind(&authority.owner)
        .bind(transaction::signed(version)?)
        .bind(transaction::signed(fence_epoch)?)
        .bind(transaction::signed(authority.version)?)
        .bind(transaction::signed(authority.fence_epoch)?)
        .bind(&authority.fence_token)
        .execute(&mut **tx)
        .await?;
        if fenced.rows_affected() != 1 {
            return Err(StoreError::StaleFence);
        }

        if self.operation.is_none() {
            ensure_json_size(details)?;
        }
        let activity = transaction::MutationActivity {
            org: organization_id,
            actor_type: "user",
            actor_id: self.actor_id,
            action,
            entity_type: "organization_resource",
            entity_id: resource_id,
            agent_id: None,
            run_id: self.run_id,
            details,
        };
        let activity_id = activity.insert(tx, self.idempotency_key).await?;
        let resource_id_owned = resource_id.to_owned();
        let receipt = Receipt {
            organization_id: organization_id.to_owned(),
            version,
            fence_epoch,
            fingerprint: self.fingerprint.to_owned(),
            activity_id: Some(activity_id.clone()),
            outcome: Outcome::Applied,
            result: match self.operation {
                Some(operation) => ResultState::OrganizationResourceMutated {
                    resource_id: resource_id_owned,
                    response,
                    operation,
                },
                None => ResultState::OrganizationResourceCreated {
                    resource_id: resource_id_owned,
                    response,
                },
            },
        };
        self.validate_receipt(&receipt, Some(resource_id))?;
        let serialized = serde_json::to_string(&receipt).map_err(|_| StoreError::InvalidReceipt)?;
        if serialized.len() > transaction::MAX_RESULT_BYTES {
            return Err(StoreError::InvalidInput);
        }
        transaction::insert_receipt(
            tx,
            self.idempotency_key,
            COMMAND_KIND_ORGANIZATION_RESOURCE,
            RECEIPT_FORMAT,
            &receipt,
            &serialized,
        )
        .await?;
        activity
            .publish(tx, &activity_id, Some(transaction::MAX_RESULT_BYTES))
            .await?;
        Ok(CommittedMutation {
            replayed: false,
            receipt,
        })
    }
}

impl ResourcePatch {
    fn parse(data: &Value) -> Result<Self, StoreError> {
        let object = data.as_object().ok_or(StoreError::InvalidResource)?;
        if object.keys().any(|key| {
            !matches!(
                key.as_str(),
                "name" | "kind" | "sourceType" | "locator" | "description" | "metadata"
            )
        }) {
            return Err(StoreError::InvalidResource);
        }
        let name = optional_nonempty_text(object, "name")?;
        let kind = optional_enum(
            object,
            "kind",
            &["file", "directory", "url", "connector_object"],
        )?;
        let source_type = optional_enum(object, "sourceType", &["external", "library"])?;
        let locator = optional_nonempty_text(object, "locator")?;
        let description = match object.get("description") {
            None => PatchField::Unset,
            Some(Value::Null) => PatchField::Set(None),
            Some(Value::String(value)) => PatchField::Set(normalize_nullable_text(value)),
            _ => return Err(StoreError::InvalidResource),
        };
        let metadata = match object.get("metadata") {
            None => PatchField::Unset,
            Some(Value::Null) => PatchField::Set(None),
            Some(Value::Object(value)) => PatchField::Set(Some(Value::Object(value.clone()))),
            _ => return Err(StoreError::InvalidResource),
        };
        Ok(Self {
            name,
            kind,
            source_type,
            locator,
            description,
            metadata,
        })
    }
}

impl ResourceCreate {
    fn parse(data: &Value) -> Result<Self, StoreError> {
        let object = data.as_object().ok_or(StoreError::InvalidResource)?;
        let required_text = |key: &str| match object.get(key) {
            Some(Value::String(value)) if !value.is_empty() => Ok(value.trim().to_owned()),
            _ => Err(StoreError::InvalidResource),
        };
        let name = required_text("name")?;
        let kind = match object.get("kind").and_then(Value::as_str) {
            Some(value) if ["file", "directory", "url", "connector_object"].contains(&value) => {
                value.to_owned()
            }
            _ => return Err(StoreError::InvalidResource),
        };
        let source_type = match object.get("sourceType").and_then(Value::as_str) {
            None => "external".to_owned(),
            Some(value) if ["external", "library"].contains(&value) => value.to_owned(),
            _ => return Err(StoreError::InvalidResource),
        };
        let locator = required_text("locator")?;
        let description = match object.get("description") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => normalize_nullable_text(value),
            _ => return Err(StoreError::InvalidResource),
        };
        let metadata = match object.get("metadata") {
            None | Some(Value::Null) => None,
            Some(Value::Object(value)) => Some(Value::Object(value.clone())),
            _ => return Err(StoreError::InvalidResource),
        };
        validate_library_resource(&source_type, &kind, &locator)?;
        Ok(Self {
            name,
            kind,
            source_type,
            locator,
            description,
            metadata,
        })
    }
}

fn optional_nonempty_text(
    object: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, StoreError> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.trim().to_owned())),
        _ => Err(StoreError::InvalidResource),
    }
}

fn optional_enum(
    object: &Map<String, Value>,
    key: &str,
    allowed: &[&str],
) -> Result<Option<String>, StoreError> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(value)) if allowed.contains(&value.as_str()) => Ok(Some(value.clone())),
        _ => Err(StoreError::InvalidResource),
    }
}

async fn apply_update(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    resource_id: &str,
    current: ResourceRow,
    patch: ResourcePatch,
) -> Result<ResourceRow, StoreError> {
    let name = patch.name.unwrap_or(current.name).trim().to_owned();
    let kind = patch.kind.unwrap_or(current.kind);
    let source_type = patch.source_type.unwrap_or(current.source_type);
    let locator = patch.locator.unwrap_or(current.locator).trim().to_owned();
    let description = match patch.description {
        PatchField::Unset => current.description,
        PatchField::Set(value) => value,
    };
    let metadata = match patch.metadata {
        PatchField::Unset => current.metadata,
        PatchField::Set(value) => value,
    };
    validate_library_resource(&source_type, &kind, &locator)?;
    if source_type == "library" {
        let duplicate = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (
               SELECT 1 FROM organization_resources
               WHERE org_id=$1::uuid AND source_type='library' AND locator=$2 AND id<>$3::uuid
             )",
        )
        .bind(organization_id)
        .bind(&locator)
        .bind(resource_id)
        .fetch_one(&mut **tx)
        .await?;
        if duplicate {
            return Err(StoreError::ResourceConflict);
        }
    }
    let metadata_json = metadata
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| StoreError::InvalidResource)?;
    let updated = sqlx::query(
        "UPDATE organization_resources
         SET name=$3, kind=$4, source_type=$5, locator=$6,
             description=$7, metadata=$8::jsonb, updated_at=now()
         WHERE id=$1::uuid AND org_id=$2::uuid
         RETURNING id::text AS id, org_id::text AS org_id, name, kind, source_type,
                   locator, description, metadata,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                   to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
    )
    .bind(resource_id)
    .bind(organization_id)
    .bind(name)
    .bind(kind)
    .bind(source_type)
    .bind(locator)
    .bind(description)
    .bind(metadata_json)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    resource_row(updated)
}

async fn lock_organization(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
) -> Result<(), StoreError> {
    let row = sqlx::query(
        "SELECT org_id FROM organization_mutation_state WHERE org_id=$1::uuid FOR UPDATE",
    )
    .bind(organization_id)
    .fetch_optional(&mut **tx)
    .await?;
    if row.is_some() {
        return Ok(());
    }
    let exists = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM organizations WHERE id=$1::uuid)",
    )
    .bind(organization_id)
    .fetch_one(&mut **tx)
    .await?;
    Err(if exists {
        StoreError::NotOwned
    } else {
        StoreError::NotFound
    })
}

async fn lock_resource_authority(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    resource_id: &str,
) -> Result<ResourceAuthority, StoreError> {
    sqlx::query(
        "INSERT INTO organization_resource_mutation_state (resource_id, org_id)
         SELECT id, org_id FROM organization_resources
         WHERE id=$1::uuid AND org_id=$2::uuid
         ON CONFLICT (resource_id) DO NOTHING",
    )
    .bind(resource_id)
    .bind(organization_id)
    .execute(&mut **tx)
    .await?;
    let row = sqlx::query(
        "SELECT org_id::text AS org_id, owner, mutation_version, fence_epoch,
                fence_token::text AS fence_token
         FROM organization_resource_mutation_state
         WHERE resource_id=$1::uuid
         FOR UPDATE",
    )
    .bind(resource_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        let exists = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM organization_resources WHERE id=$1::uuid AND org_id=$2::uuid)",
        )
        .bind(resource_id)
        .bind(organization_id)
        .fetch_one(&mut **tx)
        .await?;
        return Err(if exists {
            StoreError::NotOwned
        } else {
            StoreError::NotFound
        });
    };
    let state_org: String = row.try_get("org_id")?;
    if state_org != organization_id {
        return Err(StoreError::NotFound);
    }
    let owner: String = row.try_get("owner")?;
    if owner != "node" && owner != "rust" {
        return Err(StoreError::InvalidReceipt);
    }
    let version = transaction::unsigned(row.try_get("mutation_version")?)?;
    let fence_epoch = transaction::unsigned(row.try_get("fence_epoch")?)?;
    let fence_token: String = row.try_get("fence_token")?;
    transaction::uuid(&fence_token)?;
    Ok(ResourceAuthority {
        owner,
        version,
        fence_epoch,
        fence_token,
    })
}

async fn lock_attached_project_owners(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    resource_id: &str,
    bump_versions: bool,
) -> Result<bool, StoreError> {
    let attachment_count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM project_resource_attachments WHERE org_id=$1::uuid AND resource_id=$2::uuid",
    )
    .bind(organization_id)
    .bind(resource_id)
    .fetch_one(&mut **tx)
    .await?;
    let rows = sqlx::query(
        "SELECT a.project_id::text AS project_id, p.org_id::text AS project_org_id,
                s.owner, s.mutation_version, s.fence_epoch, s.fence_token::text AS fence_token
         FROM project_resource_attachments a
         JOIN projects p ON p.id=a.project_id
         JOIN project_goal_mutation_state s ON s.project_id=a.project_id AND s.org_id=a.org_id
         WHERE a.org_id=$1::uuid AND a.resource_id=$2::uuid
         ORDER BY a.project_id
         FOR UPDATE OF s",
    )
    .bind(organization_id)
    .bind(resource_id)
    .fetch_all(&mut **tx)
    .await?;
    if i64::try_from(rows.len()).map_err(|_| StoreError::InvalidReceipt)? != attachment_count {
        return Err(StoreError::NotOwned);
    }
    let mut rust_owned = false;
    for row in rows {
        let project_org: String = row.try_get("project_org_id")?;
        if project_org != organization_id {
            return Err(StoreError::NotFound);
        }
        let owner: String = row.try_get("owner")?;
        match owner.as_str() {
            "node" => {}
            "rust" => rust_owned = true,
            _ => return Err(StoreError::InvalidReceipt),
        }
        let version = transaction::unsigned(row.try_get("mutation_version")?)?;
        let epoch = transaction::unsigned(row.try_get("fence_epoch")?)?;
        let token: String = row.try_get("fence_token")?;
        transaction::uuid(&token)?;
        if owner == "rust" && epoch == 0 {
            return Err(StoreError::StaleFence);
        }
        if bump_versions {
            let next = version.checked_add(1).ok_or(StoreError::VersionRange)?;
            let updated = sqlx::query(
                "UPDATE project_goal_mutation_state
                 SET mutation_version=$3, updated_at=now()
                 WHERE project_id=$1::uuid AND org_id=$2::uuid
                   AND owner=$4 AND mutation_version=$5 AND fence_epoch=$6 AND fence_token=$7::uuid",
            )
            .bind(row.try_get::<String, _>("project_id")?)
            .bind(organization_id)
            .bind(transaction::signed(next)?)
            .bind(&owner)
            .bind(transaction::signed(version)?)
            .bind(transaction::signed(epoch)?)
            .bind(&token)
            .execute(&mut **tx)
            .await?;
            if updated.rows_affected() != 1 {
                return Err(StoreError::StaleFence);
            }
        }
    }
    Ok(rust_owned)
}

async fn load_resource(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    resource_id: &str,
) -> Result<Option<ResourceRow>, StoreError> {
    let row = sqlx::query(
        "SELECT id::text AS id, org_id::text AS org_id, name, kind, source_type,
                locator, description, metadata,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
         FROM organization_resources
         WHERE id=$1::uuid AND org_id=$2::uuid
         FOR UPDATE",
    )
    .bind(resource_id)
    .bind(organization_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(resource_row).transpose()
}

fn resource_row(row: sqlx::postgres::PgRow) -> Result<ResourceRow, StoreError> {
    Ok(ResourceRow {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        name: row.try_get("name")?,
        kind: row.try_get("kind")?,
        source_type: row.try_get("source_type")?,
        locator: row.try_get("locator")?,
        description: row.try_get("description")?,
        metadata: row.try_get("metadata")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn resource_response(row: &ResourceRow) -> Value {
    json!({
        "id": row.id,
        "orgId": row.org_id,
        "name": row.name,
        "kind": row.kind,
        "sourceType": row.source_type,
        "locator": row.locator,
        "description": row.description,
        "metadata": row.metadata,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    })
}

pub(crate) fn validate_library_resource(
    source_type: &str,
    kind: &str,
    locator: &str,
) -> Result<(), StoreError> {
    if source_type != "library" {
        return Ok(());
    }
    if kind != "file" && kind != "directory" {
        return Err(StoreError::InvalidResource);
    }
    let trimmed = locator.trim();
    let has_scheme = trimmed.split_once(':').is_some_and(|(scheme, _)| {
        !scheme.is_empty()
            && scheme
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"+.-".contains(&byte))
    });
    if trimmed.is_empty()
        || has_scheme
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with('~')
        || trimmed.contains('\\')
    {
        return Err(StoreError::InvalidResource);
    }
    let parts = trimmed.split('/').collect::<Vec<_>>();
    if parts.first() != Some(&"projects")
        || parts
            .iter()
            .any(|part| part.is_empty() || *part == "." || *part == "..")
        || (kind == "directory" && parts.len() < 2)
        || (kind == "file" && parts.len() < 3)
    {
        return Err(StoreError::InvalidResource);
    }
    Ok(())
}

impl ResourceMutation<'_> {
    async fn replay(
        &self,
        tx: &mut transaction::Tx<'_>,
        resource_id: Option<&str>,
    ) -> Result<Option<CommittedMutation>, StoreError> {
        let row = sqlx::query(
            "SELECT command_kind, command_fingerprint, receipt_format, outcome,
                    resulting_version, fence_epoch, activity_id::text AS activity_id,
                    CASE WHEN octet_length(result::text) <= $3 THEN result::text ELSE NULL END AS result_text
             FROM organization_mutation_receipts
             WHERE org_id=$1::uuid AND idempotency_key=$2",
        )
        .bind(self.organization_id)
        .bind(self.idempotency_key)
        .bind(i64::try_from(transaction::MAX_RESULT_BYTES).expect("receipt bound fits BIGINT"))
        .fetch_optional(&mut **tx)
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        if row.try_get::<String, _>("command_kind")? != COMMAND_KIND_ORGANIZATION_RESOURCE
            || row.try_get::<String, _>("command_fingerprint")? != self.fingerprint
        {
            return Err(StoreError::IdempotencyConflict);
        }
        let (receipt, _) = transaction::decode_receipt(&row, RECEIPT_FORMAT, false)?;
        if receipt.activity_id != row.try_get::<Option<String>, _>("activity_id")?
            || receipt.version != transaction::unsigned(row.try_get("resulting_version")?)?
            || receipt.fence_epoch != transaction::unsigned(row.try_get("fence_epoch")?)?
            || receipt.outcome != Outcome::Applied
        {
            return Err(StoreError::InvalidReceipt);
        }
        self.validate_receipt(&receipt, resource_id)?;
        Ok(Some(CommittedMutation {
            replayed: true,
            receipt,
        }))
    }

    fn validate_receipt(
        &self,
        receipt: &Receipt,
        expected_id: Option<&str>,
    ) -> Result<(), StoreError> {
        let (resource_id, response) = match &receipt.result {
            ResultState::OrganizationResourceCreated {
                resource_id,
                response,
            } if self.operation.is_none() => (resource_id, response),
            ResultState::OrganizationResourceMutated {
                resource_id,
                response,
                operation,
            } if Some(*operation) == self.operation && expected_id.is_some() => {
                (resource_id, response)
            }
            _ => return Err(StoreError::InvalidReceipt),
        };
        if receipt.organization_id != self.organization_id
            || receipt.fingerprint != self.fingerprint
            || receipt.activity_id.as_deref().is_none_or(str::is_empty)
            || expected_id.is_some_and(|id| id != resource_id)
            || response.get("id").and_then(Value::as_str) != Some(resource_id)
            || response.get("orgId").and_then(Value::as_str) != Some(self.organization_id)
            || receipt.version == 0
            || receipt.fence_epoch == 0
        {
            return Err(StoreError::InvalidReceipt);
        }
        ensure_json_size(response)
    }
}

fn create_command_fingerprint(
    organization_id: &str,
    actor_id: &str,
    idempotency_key: &str,
    input: &ResourceCreate,
) -> Result<String, StoreError> {
    let identity = json!({
        "adapter_format": 1,
        "kind": COMMAND_KIND_ORGANIZATION_RESOURCE,
        "organization_id": organization_id,
        "actor_kind": "board",
        "actor_id": actor_id,
        "idempotency_key": idempotency_key,
        "operation": "create",
        "data": {
            "name": input.name,
            "kind": input.kind,
            "sourceType": input.source_type,
            "locator": input.locator,
            "description": input.description,
            "metadata": input.metadata,
        },
    });
    transaction::ensure_json_size(&identity, transaction::MAX_COMMAND_BYTES)?;
    transaction::command_hash(&identity)
}

fn validate_bounded_text(value: &str, max_bytes: usize) -> Result<(), StoreError> {
    if value.is_empty()
        || value.len() > max_bytes
        || value
            .bytes()
            .any(|byte| byte == 0 || byte.is_ascii_control())
    {
        return Err(StoreError::InvalidInput);
    }
    Ok(())
}

fn command_fingerprint(
    organization_id: &str,
    resource_id: &str,
    actor_id: &str,
    run_id: Option<&str>,
    idempotency_key: &str,
    operation: OrganizationResourceOperation,
    data: &Value,
) -> Result<String, StoreError> {
    let identity = json!({
        "adapter_format": 1,
        "kind": COMMAND_KIND_ORGANIZATION_RESOURCE,
        "organization_id": organization_id,
        "resource_id": resource_id,
        "actor_kind": "board",
        "actor_id": actor_id,
        "run_id": run_id,
        "idempotency_key": idempotency_key,
        "operation": match operation {
            OrganizationResourceOperation::Update => "update",
            OrganizationResourceOperation::Delete => "delete",
        },
        "data": data,
    });
    transaction::ensure_json_size(&identity, transaction::MAX_COMMAND_BYTES)?;
    transaction::command_hash(&identity)
}

fn canonical_uuid(value: &str) -> Result<String, StoreError> {
    let canonical = value.to_ascii_lowercase();
    transaction::uuid(&canonical)?;
    Ok(canonical)
}

fn normalize_nullable_text(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn ensure_json_size(value: &Value) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec(value).map_err(|_| StoreError::InvalidReceipt)?;
    if bytes.len() > transaction::MAX_RESULT_BYTES {
        return Err(StoreError::InvalidInput);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        ResourceCreate, ResourcePatch, command_fingerprint, create_command_fingerprint,
        validate_library_resource,
    };
    use crate::OrganizationResourceOperation;
    use serde_json::json;

    #[test]
    fn resource_patch_preserves_nullable_metadata_and_normalizes_description() {
        let patch =
            ResourcePatch::parse(&json!({ "metadata": null, "description": "  " })).unwrap();
        assert_eq!(patch.metadata, super::PatchField::Set(None));
        assert_eq!(patch.description, super::PatchField::Set(None));
    }

    #[test]
    fn resource_patch_rejects_unknown_fields_and_non_object_metadata() {
        assert!(ResourcePatch::parse(&json!({ "metadata": [] })).is_err());
        assert!(ResourcePatch::parse(&json!({ "unexpected": true })).is_err());
    }

    #[test]
    fn resource_create_normalizes_legacy_fields_and_defaults_source_type() {
        let create = ResourceCreate::parse(&json!({
            "name": "  Guide  ",
            "kind": "file",
            "locator": "  https://example.test/guide  ",
            "description": "  ",
            "metadata": {"source":"legacy"},
            "unknownLegacyField": true
        }))
        .unwrap();
        assert_eq!(create.name, "Guide");
        assert_eq!(create.kind, "file");
        assert_eq!(create.source_type, "external");
        assert_eq!(create.locator, "https://example.test/guide");
        assert_eq!(create.description, None);
        assert_eq!(create.metadata, Some(json!({"source":"legacy"})));
    }

    #[test]
    fn resource_create_applies_the_existing_library_validation_contract() {
        assert!(
            ResourceCreate::parse(&json!({
                "name": "source",
                "kind": "file",
                "sourceType": "library",
                "locator": "projects/shared/README.md"
            }))
            .is_ok()
        );
        assert!(
            ResourceCreate::parse(&json!({
                "name": "source",
                "kind": "url",
                "sourceType": "library",
                "locator": "projects/shared/README.md"
            }))
            .is_err()
        );
        assert!(
            ResourceCreate::parse(&json!({
                "name": "source",
                "kind": "file",
                "sourceType": "library",
                "locator": "projects/../secret"
            }))
            .is_err()
        );
    }

    #[test]
    fn resource_create_fingerprint_binds_actor_and_normalized_payload() {
        let input = ResourceCreate::parse(&json!({
            "name": "  Docs  ",
            "kind": "directory",
            "locator": " https://example.test/docs "
        }))
        .unwrap();
        let fingerprint = create_command_fingerprint(
            "11111111-1111-4111-8111-111111111111",
            "user-1",
            "create-key",
            &input,
        )
        .unwrap();
        assert_eq!(
            fingerprint,
            create_command_fingerprint(
                "11111111-1111-4111-8111-111111111111",
                "user-1",
                "create-key",
                &input,
            )
            .unwrap()
        );
        assert_ne!(
            fingerprint,
            create_command_fingerprint(
                "11111111-1111-4111-8111-111111111111",
                "user-2",
                "create-key",
                &input,
            )
            .unwrap()
        );
    }

    #[test]
    fn library_resource_paths_match_the_project_library_contract() {
        assert!(validate_library_resource("library", "file", "projects/shared/README.md").is_ok());
        assert!(validate_library_resource("library", "directory", "projects/shared").is_ok());
        assert!(validate_library_resource("library", "file", "projects/../secret").is_err());
        assert!(validate_library_resource("library", "url", "projects/shared/resource").is_err());
    }

    #[test]
    fn resource_command_fingerprint_binds_operation_and_payload() {
        let common = (
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
            "33333333-3333-4333-8333-333333333333",
            None,
            "resource-key",
        );
        let update = command_fingerprint(
            common.0,
            common.1,
            common.2,
            common.3,
            common.4,
            OrganizationResourceOperation::Update,
            &json!({ "name": "one" }),
        )
        .unwrap();
        let changed = command_fingerprint(
            common.0,
            common.1,
            common.2,
            common.3,
            common.4,
            OrganizationResourceOperation::Update,
            &json!({ "name": "two" }),
        )
        .unwrap();
        let delete = command_fingerprint(
            common.0,
            common.1,
            common.2,
            common.3,
            common.4,
            OrganizationResourceOperation::Delete,
            &json!({}),
        )
        .unwrap();
        assert_ne!(update, changed);
        assert_ne!(update, delete);
    }
}
