//! Private SQLx persistence for fenced D1 mutations and Project read projections.
//!
//! This crate has no routes, listeners, or Node integration. A caller must
//! supply input that crossed the trusted core boundary. Existing-entity mutations
//! require their durable Rust ownership fence; creation assigns ownership only
//! to the newly inserted Project under the shared organization mutex. Project
//! reads are pure, organization-scoped projections independent of ownership.

// Keep positional parameters beside the SQL. Group related parameters when
// a statement is long. Each expression is bound once, left to right, with its
// own SQLx type. Fetching, locking and error handling stay at the call site.
macro_rules! pg_query {
    ($sql:expr, $([$($arg:expr),+ $(,)?]),+ $(,)?) => {
        sqlx::query($sql)$($( .bind($arg) )+)+
    };
}

// Mark the output type explicitly. A SQL variable followed by two bind
// groups must never be parsed as a type followed by an array expression.
macro_rules! pg_scalar {
    (as $out:ty, $sql:expr, $([$($arg:expr),+ $(,)?]),+ $(,)?) => {
        sqlx::query_scalar::<_, $out>($sql)$($( .bind($arg) )+)+
    };
    ($sql:expr, $([$($arg:expr),+ $(,)?]),+ $(,)?) => {
        sqlx::query_scalar($sql)$($( .bind($arg) )+)+
    };
}

// Preserve each API's own error type and SQL variant name. Domain errors
// precede the transparent storage conversions in these enums.
macro_rules! persistence_error {
    ($name:ident, $sql:ident $(; $($domain:tt)*)?) => {
        #[derive(Debug, thiserror::Error)]
        pub enum $name {
            $($($domain)*)?
            #[error(transparent)]
            Store(#[from] StoreError),
            #[error(transparent)]
            $sql(#[from] sqlx::Error),
            #[error(transparent)]
            Json(#[from] serde_json::Error),
        }
    };
}

macro_rules! string_getters {
    ($($field:ident),+ $(,)?) => {
        $(
            pub fn $field(&self) -> &str {
                &self.$field
            }
        )+
    };
}

// A failed validation returns its own domain error. Keep the predicate in
// failure form and construct the error only on the rejected path.
macro_rules! reject_if {
    ($invalid:expr, $error:expr $(,)?) => {
        if $invalid {
            return Err($error);
        }
    };
}

// Value and Map have distinct get methods. Apply the requested decoder
// only to a present key, leaving defaults and validation to the caller.
macro_rules! json_field {
    ($object:expr, $key:expr, $decode:path) => {
        $object.get($key).and_then($decode)
    };
}

// Decode owned Postgres text. A nullable column still propagates a missing
// column or a type mismatch. Callers choose how to handle the Result.
macro_rules! pg_text {
    ($row:expr, $column:literal) => {
        $row.try_get::<String, _>($column)
    };
    ($row:expr, $column:literal, nullable) => {
        $row.try_get::<Option<String>, _>($column)
    };
}

mod activity;
pub mod activity_link_reads;
pub mod activity_reads;
pub mod activity_write;
pub mod agent_core;
pub mod agent_issue_creation;
pub mod approval_reads;
pub mod assets;
pub mod automation_issue_finalization;
pub mod automation_management;
pub mod automation_reads;
mod branding;
pub mod calendar;
mod command_json;
pub mod cost_reads;
pub mod goal_budget;
pub mod goal_costs;
pub mod goal_reads;
pub mod goal_run_cancellation;
pub mod goal_run_resources;
pub mod goal_runs;
mod goal_sets;
pub mod goal_start;
pub mod goal_writes;
pub mod issue_attachments;
pub mod issue_checkout;
pub mod issue_comments;
pub mod issue_core_reads;
pub mod issue_core_writes;
mod issue_input_validation;
pub mod issue_lifecycle_analytics;
pub(crate) mod issue_messenger_cleanup;
pub mod issue_metadata_reads;
pub mod issue_work_products;
pub mod label_writes;
pub mod legacy_read_json;
mod links;
pub mod messenger_reads;
pub mod native_chat;
pub mod organization_catalog_reads;
pub mod organization_mutations;
pub mod organization_reads;
mod organization_resources;
pub mod overview_reads;
pub(crate) mod product_analytics;
mod project_creations;
mod project_deletions;
pub mod project_library;
mod project_patches;
mod project_public_writes;
pub mod project_reads;
pub mod request_reads;
mod row_projection;
pub mod run_visibility;
pub mod run_workspace_reads;
pub mod run_workspace_updates;
pub mod runtime_bindings;
pub mod runtime_spans;
pub mod secrets;
mod transaction;

use rudder_organization_mutation_core::{
    OrganizationBrandingCommand, OrganizationSettingsSnapshot,
};
use rudder_project_goal_link_core::{
    Operation, ProjectGoalLinkCommand, ProjectGoalLinkState, ProjectGoalSetState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Row};
use thiserror::Error;

pub use project_creations::{
    ProjectCreateCommand, ProjectCreateProvisionRequest, ProjectCreateProvisioned,
    ProjectCreateProvisioner,
};

/// Shared JavaScript input semantics. Individual schemas choose which fields
/// to trim, whether null is allowed, and how to order their errors.
/// ECMAScript trims BOM but keeps U+0085, including in persisted Library paths.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
            '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
            '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn is_legacy_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|index| bytes[*index] == b'-')
        && matches!(bytes[14], b'1'..=b'5')
        && matches!(bytes[19].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| [8, 13, 18, 23].contains(&index) || byte.is_ascii_hexdigit())
}

/// The caller chooses the appropriate whitespace semantics before parsing.
/// Short references use 8 to 32 ASCII hex digits and an entity-specific tag.
fn short_ref_prefix(reference: &str, expected: &str) -> Option<String> {
    let (kind, prefix) = reference.split_once('_')?;
    (kind.eq_ignore_ascii_case(expected)
        && (8..=32).contains(&prefix.len())
        && prefix.bytes().all(|byte| byte.is_ascii_hexdigit()))
    .then(|| prefix.to_ascii_lowercase())
}

fn empty_string_issue(path: Value) -> Value {
    serde_json::json!({
        "code":"too_small", "minimum":1, "type":"string", "inclusive":true,
        "exact":false, "path":path, "message":"String must contain at least 1 character(s)"
    })
}

fn invalid_type(expected: &str, value: Option<&Value>, path: Value) -> Value {
    let received = match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    };
    let message = if value.is_none() {
        "Required".to_owned()
    } else {
        format!("Expected {expected}, received {received}")
    };
    serde_json::json!({
        "code":"invalid_type",
        "expected":expected,
        "received":received,
        "path":path,
        "message":message,
    })
}

const COMMAND_KIND_BRANDING: &str = "organization_branding";
const COMMAND_KIND_PROJECT_GOAL_LINK: &str = "project_goal_link";
const COMMAND_KIND_PROJECT_GOAL_SET: &str = "project_goal_set_replacement";
const COMMAND_KIND_PROJECT_DELETE: &str = "project_delete";
const COMMAND_KIND_PROJECT_CREATE: &str = "project_create";
const COMMAND_KIND_ORGANIZATION_RESOURCE: &str = "organization_resource";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OrganizationBrandingActivityAction {
    OrganizationUpdated,
    OrganizationBrandingUpdated,
}

impl OrganizationBrandingActivityAction {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::OrganizationUpdated => "organization.updated",
            Self::OrganizationBrandingUpdated => "organization.branding_updated",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Applied,
    Noop,
}

impl Outcome {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Applied => "applied",
            Self::Noop => "noop",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResultState {
    OrganizationBranding {
        state: OrganizationSettingsSnapshot,
        state_integrity: String,
    },
    ProjectGoalLink {
        state: Box<ProjectGoalLinkState>,
        project_id: String,
        goal_id: String,
        operation: Operation,
        link_identifier: String,
        core_fingerprint: String,
        target_version: u64,
        target_fence_epoch: u64,
        linked: bool,
        cancelled: bool,
        primary_goal_after: Option<String>,
        state_integrity: String,
        target_integrity: String,
    },
    ProjectGoalSetReplacement {
        state: Box<ProjectGoalSetState>,
        project_id: String,
        goal_ids: Vec<String>,
        primary_goal_after: Option<String>,
        state_integrity: String,
    },
    ProjectPatch {
        project_id: String,
        patch_fingerprint: String,
        goal_ids: Vec<String>,
        primary_goal_after: Option<String>,
        state_integrity: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mutation_origin: Option<ProjectPatchMutationOrigin>,
    },
    ProjectDeleted {
        project_id: String,
        response: Value,
    },
    ProjectCreated {
        project_id: String,
        response: Value,
    },
    OrganizationResourceMutated {
        resource_id: String,
        response: Value,
        operation: OrganizationResourceOperation,
    },
    OrganizationResourceCreated {
        resource_id: String,
        response: Value,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OrganizationResourceOperation {
    Update,
    Delete,
}

#[derive(Clone, Debug)]
pub struct OrganizationResourceCommand {
    pub organization_id: String,
    pub resource_id: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub idempotency_key: String,
    pub run_id: Option<String>,
    pub operation: OrganizationResourceOperation,
    pub data: Value,
}

#[derive(Clone, Debug)]
pub struct OrganizationResourceCreateCommand {
    pub organization_id: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub idempotency_key: String,
    pub run_id: Option<String>,
    pub data: Value,
}

#[derive(Debug, Error)]
pub enum PublicOrganizationResourceError {
    #[error("the current identity is unauthorized")]
    Unauthorized,
    #[error("the current identity is forbidden")]
    Forbidden,
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Catalog(#[from] organization_catalog_reads::OrganizationCatalogReadError),
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectPatchMutationOrigin {
    Standard,
    OrganizationImport,
}

#[derive(Clone, Debug)]
pub struct ProjectPatchCommand {
    pub organization_id: String,
    pub project_id: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub run_id: Option<String>,
    pub idempotency_key: String,
    pub expected_version: u64,
    pub fence_epoch: u64,
    pub patch: Value,
    pub mutation_origin: ProjectPatchMutationOrigin,
}

#[derive(Clone, Debug)]
pub struct ProjectDeleteCommand {
    pub organization_id: String,
    pub project_id: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub run_id: Option<String>,
    pub idempotency_key: String,
    pub expected_version: u64,
    pub fence_epoch: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectDeleteContext {
    pub expected_version: u64,
    pub fence_epoch: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub organization_id: String,
    pub version: u64,
    pub fence_epoch: u64,
    pub fingerprint: String,
    pub activity_id: Option<String>,
    pub outcome: Outcome,
    pub result: ResultState,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommittedMutation {
    pub replayed: bool,
    pub receipt: Receipt,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MutationScope {
    pub organization_id: String,
    pub owner: String,
    pub version: u64,
    pub fence_epoch: u64,
    pub fence_token: String,
}

impl MutationScope {
    fn from_row(organization_id: String, row: sqlx::postgres::PgRow) -> Result<Self, StoreError> {
        Ok(Self {
            organization_id,
            owner: row.try_get("owner")?,
            version: transaction::unsigned(row.try_get("mutation_version")?)?,
            fence_epoch: transaction::unsigned(row.try_get("fence_epoch")?)?,
            fence_token: transaction::uuid(&row.try_get::<String, _>("fence_token")?)?.to_owned(),
        })
    }
}

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("organization or scoped entity was not found")]
    NotFound,
    #[error("Rust does not own this organization mutation boundary")]
    NotOwned,
    #[error("actor binding or current CEO authority is invalid")]
    Unauthorized,
    #[error("public identity is no longer authorized")]
    PublicIdentityUnauthorized,
    #[error("public identity is forbidden from this organization")]
    PublicIdentityForbidden,
    #[error("Goal command conflicts with current Goal state")]
    GoalConflict,
    #[error("actor is not allowed to perform this Goal command")]
    GoalForbidden,
    #[error("invalid bounded command input")]
    InvalidInput,
    #[error("invalid project resource input")]
    InvalidResource,
    #[error("a conflicting Library resource already exists")]
    ResourceConflict,
    #[error("organization mutation conflicts with existing state: {0}")]
    OrganizationConflict(String),
    #[error("organization input is invalid: {0}")]
    OrganizationInvalid(String),
    #[error("organization response projection failed: {0}")]
    OrganizationRead(#[from] organization_reads::OrganizationReadError),
    #[error("project Library provisioning failed: {0}")]
    Provisioning(String),
    #[error("project Library create intent conflicts with its original binding")]
    ProvisioningConflict,
    #[error("legacy primary-goal projection is inconsistent")]
    InvalidProjection,
    #[error("organization mutation version is stale")]
    StaleVersion,
    #[error("organization ownership fence is stale")]
    StaleFence,
    #[error("version exceeds the PostgreSQL BIGINT range")]
    VersionRange,
    #[error("organization idempotency key conflicts with its original command")]
    IdempotencyConflict,
    #[error("unsupported or inconsistent durable receipt")]
    InvalidReceipt,
    #[error("branding contract rejected the command: {0}")]
    Branding(#[from] rudder_organization_mutation_core::MutationError),
    #[error("link contract rejected the command: {0}")]
    Link(#[from] rudder_project_goal_link_core::LinkMutationError),
    #[error("database transaction failed")]
    Database(#[from] sqlx::Error),
}

#[derive(Clone)]
pub struct MutationStore {
    pool: PgPool,
}

impl MutationStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Create a Rust-owned Project and its complete response atomically. The
    /// required hook establishes synchronous Library readiness before commit;
    /// durable receipt replay never invokes it again.
    pub async fn project_create(
        &self,
        command: ProjectCreateCommand,
        provisioner: &dyn ProjectCreateProvisioner,
    ) -> Result<CommittedMutation, StoreError> {
        let input = project_creations::Input::parse(&command.data)?;
        let metadata = transaction::Metadata::project_create(&command)?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result =
            project_creations::apply(&mut tx, command, input, &metadata, provisioner).await;
        transaction::finish(tx, result).await
    }

    /// Create a Project through the public boundary. Identity is revalidated
    /// after locking the organization mutation boundary and in the same
    /// transaction as Project creation, receipt, audit, and ownership state.
    pub async fn project_create_public(
        &self,
        command: ProjectCreateCommand,
        provisioner: &dyn ProjectCreateProvisioner,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<CommittedMutation, StoreError> {
        project_public_writes::create(&self.pool, command, provisioner, authorizer).await
    }

    /// Read the current organization fence before constructing an opaque
    /// command. The SQLx mutation transaction repeats this check while
    /// holding the organization row lock; this read only supplies the
    /// optimistic version/fence expected by the command.
    pub async fn organization_scope(
        &self,
        organization_id: &str,
    ) -> Result<MutationScope, StoreError> {
        self.read_organization_scope(
            organization_id,
            "SELECT owner, mutation_version, fence_epoch, fence_token::text AS fence_token
             FROM organization_mutation_state
             WHERE org_id=$1::uuid",
        )
        .await
    }

    pub async fn organization_branding_scope(
        &self,
        organization_id: &str,
    ) -> Result<MutationScope, StoreError> {
        self.read_organization_scope(
            organization_id,
            "SELECT owner, mutation_version, fence_epoch, fence_token::text AS fence_token
             FROM organization_branding_mutation_state
             WHERE org_id=$1::uuid",
        )
        .await
    }

    async fn read_organization_scope(
        &self,
        organization_id: &str,
        statement: &'static str,
    ) -> Result<MutationScope, StoreError> {
        let organization_id = transaction::uuid(organization_id)?.to_owned();
        let exists = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM organizations WHERE id=$1::uuid)",
        )
        .bind(&organization_id)
        .fetch_one(&self.pool)
        .await?;
        if !exists {
            return Err(StoreError::NotFound);
        }

        let row = sqlx::query(statement)
            .bind(&organization_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotOwned)?;
        MutationScope::from_row(organization_id, row)
    }

    /// Return the server-owned optimistic context for one mutation key.
    ///
    /// A replay must reconstruct the original command fingerprint, including
    /// its original version/fence, without allowing the request to provide
    /// either value. New keys use the current scope; existing keys use the
    /// receipt's predecessor version and recorded fence.
    pub async fn organization_scope_for_idempotency(
        &self,
        organization_id: &str,
        idempotency_key: &str,
    ) -> Result<MutationScope, StoreError> {
        self.scope_from_receipt(
            self.organization_scope(organization_id).await?,
            idempotency_key,
            "SELECT resulting_version, fence_epoch
             FROM organization_mutation_receipts
             WHERE org_id=$1::uuid AND idempotency_key=$2",
        )
        .await
    }

    pub async fn organization_branding_scope_for_idempotency(
        &self,
        organization_id: &str,
        idempotency_key: &str,
    ) -> Result<MutationScope, StoreError> {
        self.scope_from_receipt(
            self.organization_branding_scope(organization_id).await?,
            idempotency_key,
            "SELECT resulting_version, fence_epoch
             FROM organization_branding_mutation_receipts
             WHERE org_id=$1::uuid AND idempotency_key=$2",
        )
        .await
    }

    pub async fn project_scope(&self, project_id: &str) -> Result<MutationScope, StoreError> {
        let project_id = transaction::uuid(project_id)?.to_owned();
        let organization_id =
            sqlx::query_scalar::<_, String>("SELECT org_id::text FROM projects WHERE id=$1::uuid")
                .bind(&project_id)
                .fetch_optional(&self.pool)
                .await?
                .ok_or(StoreError::NotFound)?;
        let row = pg_query!(
            "SELECT owner, mutation_version, fence_epoch, fence_token::text AS fence_token
             FROM project_goal_mutation_state
             WHERE project_id=$1::uuid AND org_id=$2::uuid",
            [&project_id, &organization_id],
        )
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotOwned)?;
        MutationScope::from_row(organization_id, row)
    }

    /// Return the server-owned optimistic context for a Project mutation key.
    ///
    /// Resolving the organization through the Project keeps the HTTP route
    /// organization-scoped while allowing replay to recover the original
    /// receipt version and fence without trusting client-supplied values.
    pub async fn project_scope_for_idempotency(
        &self,
        project_id: &str,
        idempotency_key: &str,
    ) -> Result<MutationScope, StoreError> {
        self.scope_from_receipt(
            self.project_scope(project_id).await?,
            idempotency_key,
            "SELECT resulting_version, fence_epoch
             FROM organization_mutation_receipts
             WHERE org_id=$1::uuid
               AND idempotency_key=$2
               AND command_kind IN ('project_goal_link', 'project_goal_set_replacement')",
        )
        .await
    }

    async fn scope_from_receipt(
        &self,
        mut scope: MutationScope,
        idempotency_key: &str,
        statement: &'static str,
    ) -> Result<MutationScope, StoreError> {
        let row = pg_query!(statement, [&scope.organization_id, idempotency_key],)
            .fetch_optional(&self.pool)
            .await?;
        if let Some(row) = row {
            let resulting_version: i64 = row.try_get("resulting_version")?;
            scope.version = transaction::unsigned(resulting_version)?
                .checked_sub(1)
                .ok_or(StoreError::InvalidReceipt)?;
            scope.fence_epoch = transaction::unsigned(row.try_get("fence_epoch")?)?;
        }
        Ok(scope)
    }

    /// Apply an already validated organization branding command privately.
    pub async fn branding(
        &self,
        command: OrganizationBrandingCommand,
    ) -> Result<CommittedMutation, StoreError> {
        self.branding_with_activity_action(
            command,
            OrganizationBrandingActivityAction::OrganizationBrandingUpdated,
        )
        .await
    }

    /// Apply branding from a route whose legacy activity action is part of its
    /// idempotency identity.
    pub async fn branding_with_activity_action(
        &self,
        command: OrganizationBrandingCommand,
        activity_action: OrganizationBrandingActivityAction,
    ) -> Result<CommittedMutation, StoreError> {
        let metadata = transaction::Metadata::branding(&command, activity_action)?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result = branding::apply(&mut tx, command, &metadata).await;
        transaction::finish(tx, result).await
    }

    /// Apply an already validated Project↔Goal command and its explicit legacy
    /// `projects.goal_id` projection in one private transaction.
    pub async fn project_goal(
        &self,
        command: ProjectGoalLinkCommand,
        primary_goal_after: Option<String>,
    ) -> Result<CommittedMutation, StoreError> {
        let metadata = transaction::Metadata::project_goal(&command, primary_goal_after.clone())?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result = links::apply(&mut tx, command, primary_goal_after, &metadata).await;
        transaction::finish(tx, result).await
    }

    /// Apply an atomic complete Project goal-set replacement privately.
    ///
    /// This is the behavior-equivalent command for the existing Project
    /// update contract: it replaces every join row and the legacy primary
    /// projection in one transaction before recording activity and receipt.
    pub async fn project_goal_set(
        &self,
        command: rudder_project_goal_link_core::ProjectGoalSetReplacementCommand,
    ) -> Result<CommittedMutation, StoreError> {
        let metadata = transaction::Metadata::project_goal_set(&command)?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result = goal_sets::apply(&mut tx, command, &metadata).await;
        transaction::finish(tx, result).await
    }

    /// Apply a complete Project PATCH and its optional Goal replacement under
    /// the already-owned per-Project Goal fence and one PostgreSQL transaction.
    pub async fn project_patch(
        &self,
        command: ProjectPatchCommand,
    ) -> Result<CommittedMutation, StoreError> {
        let patch = project_patches::Patch::parse(&command.patch)?;
        let metadata = transaction::Metadata::project_patch(&command, &patch)?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result = project_patches::apply(&mut tx, command, patch, &metadata).await;
        transaction::finish(tx, result).await
    }

    /// Apply a public Project patch after atomically claiming a legacy
    /// Node-owned Project fence when needed.
    pub async fn project_patch_public(
        &self,
        command: ProjectPatchCommand,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<CommittedMutation, StoreError> {
        project_public_writes::patch(&self.pool, command, authorizer).await
    }

    /// Read the optimistic component context for deletion or a durable replay.
    /// A matching receipt survives the Project fence cascade and takes
    /// precedence over any Project row recreated with the same UUID.
    pub async fn project_delete_context_for_idempotency(
        &self,
        organization_id: &str,
        project_id: &str,
        idempotency_key: &str,
    ) -> Result<ProjectDeleteContext, StoreError> {
        let organization_id = transaction::uuid(organization_id)?.to_owned();
        let project_id = transaction::uuid(project_id)?.to_owned();
        if idempotency_key.is_empty() || idempotency_key.len() > 256 {
            return Err(StoreError::InvalidInput);
        }

        let receipt = pg_query!(
            "SELECT command_kind, resulting_version, fence_epoch
             FROM organization_mutation_receipts
             WHERE org_id=$1::uuid AND idempotency_key=$2",
            [&organization_id, idempotency_key],
        )
        .fetch_optional(&self.pool)
        .await?;
        if let Some(receipt) = receipt {
            if receipt.try_get::<String, _>("command_kind")? != COMMAND_KIND_PROJECT_DELETE {
                return Ok(ProjectDeleteContext {
                    expected_version: 0,
                    fence_epoch: 0,
                });
            }
            let resulting_version =
                transaction::unsigned(receipt.try_get::<i64, _>("resulting_version")?)?;
            return Ok(ProjectDeleteContext {
                expected_version: resulting_version
                    .checked_sub(1)
                    .ok_or(StoreError::InvalidReceipt)?,
                fence_epoch: transaction::unsigned(receipt.try_get("fence_epoch")?)?,
            });
        }

        let scope = self.project_scope(&project_id).await?;
        if scope.organization_id != organization_id {
            return Err(StoreError::NotFound);
        }
        Ok(ProjectDeleteContext {
            expected_version: scope.version,
            fence_epoch: scope.fence_epoch,
        })
    }

    /// Delete one Project only while Rust owns its Project component fence.
    pub async fn project_delete(
        &self,
        command: ProjectDeleteCommand,
    ) -> Result<CommittedMutation, StoreError> {
        let metadata = transaction::Metadata::project_delete(&command)?;
        let mut tx = transaction::begin(&self.pool).await?;
        let result = project_deletions::apply(&mut tx, command, &metadata).await;
        transaction::finish(tx, result).await
    }

    /// Delete a public Project, including a matching durable replay after the
    /// Project row and its component fence have been removed.
    pub async fn project_delete_public(
        &self,
        command: ProjectDeleteCommand,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<CommittedMutation, StoreError> {
        project_public_writes::delete(&self.pool, command, authorizer).await
    }

    /// Read the exact response persisted for a Project resource-attachment
    /// mutation. This is used only after the public mutation has committed.
    pub async fn project_resource_attachment_response(
        &self,
        organization_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<serde_json::Value>, StoreError> {
        project_public_writes::attachment_response(&self.pool, organization_id, idempotency_key)
            .await
    }

    /// Apply an organization resource update or delete through its component
    /// ownership fence and persist the resource response as a durable receipt.
    pub async fn organization_resource_mutate(
        &self,
        command: OrganizationResourceCommand,
    ) -> Result<CommittedMutation, StoreError> {
        organization_resources::mutate(&self.pool, command).await
    }

    /// Mutate an organization resource from the direct public Rust ingress.
    /// Unlike the signed private pilot command above, this path revalidates
    /// the current public identity in the same transaction and may atomically
    /// claim a legacy Node-owned resource before changing it.
    pub async fn organization_resource_mutate_public(
        &self,
        command: OrganizationResourceCommand,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<CommittedMutation, PublicOrganizationResourceError> {
        organization_resources::mutate_public(&self.pool, command, authorizer).await
    }

    /// Create or reuse an organization resource through the direct public
    /// ingress, with identity revalidation, resource ownership, audit, and
    /// outbox effects committed atomically.
    pub async fn organization_resource_create_public(
        &self,
        command: OrganizationResourceCreateCommand,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<CommittedMutation, PublicOrganizationResourceError> {
        organization_resources::create_public(&self.pool, command, authorizer).await
    }

    /// Read the organization catalog under the same repeatable-read snapshot
    /// used to revalidate the public identity.
    pub async fn organization_catalog_read_public(
        &self,
        organization_id: &str,
        input: &organization_catalog_reads::OrganizationCatalogReadInput,
        authorizer: &dyn agent_core::NativeAgentAuthorizer,
    ) -> Result<String, PublicOrganizationResourceError> {
        organization_catalog_reads::read_organization_catalog_public(
            &self.pool,
            organization_id,
            input,
            authorizer,
        )
        .await
        .map_err(PublicOrganizationResourceError::from)
    }
}

pub(crate) const fn branding_kind() -> &'static str {
    COMMAND_KIND_BRANDING
}

pub(crate) const fn project_goal_kind() -> &'static str {
    COMMAND_KIND_PROJECT_GOAL_LINK
}

pub(crate) const fn project_goal_set_kind() -> &'static str {
    COMMAND_KIND_PROJECT_GOAL_SET
}

pub(crate) const fn project_delete_kind() -> &'static str {
    COMMAND_KIND_PROJECT_DELETE
}

pub(crate) const fn project_create_kind() -> &'static str {
    COMMAND_KIND_PROJECT_CREATE
}
