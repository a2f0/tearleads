# Neither role sets `ttl`, so neither expires. Newer PlanetScale providers read
# "never" back as null, so a configured 0 would make them replace both logins.
resource "planetscale_postgres_branch_role" "runtime" {
  organization    = data.planetscale_postgres_branch.main.organization
  database        = data.planetscale_postgres_branch.main.database
  branch          = data.planetscale_postgres_branch.main.name
  name            = "tearleads-runtime"
  inherited_roles = ["pg_read_all_data", "pg_write_all_data"]

  lifecycle {
    prevent_destroy = true
  }
}

resource "planetscale_postgres_branch_role" "migrations" {
  organization    = data.planetscale_postgres_branch.main.organization
  database        = data.planetscale_postgres_branch.main.database
  branch          = data.planetscale_postgres_branch.main.name
  name            = "tearleads-migrations"
  inherited_roles = ["postgres"]

  lifecycle {
    prevent_destroy = true
  }
}

# Consumed by packages/api/scripts/deployApi.sh, which runs migrations with
# the migration login. Hyperdrive owns the runtime login. This stays
# in the database state and never in the edge stack.
output "api_connection" {
  description = "Sensitive migration connection for the API deploy host"
  sensitive   = true
  precondition {
    condition     = planetscale_postgres_branch_role.runtime.access_host_url == planetscale_postgres_branch_role.migrations.access_host_url
    error_message = "The runtime and migration roles must share the branch connection host."
  }
  value = {
    postgres_host               = planetscale_postgres_branch_role.runtime.access_host_url
    postgres_migration_port     = "5432"
    postgres_db                 = planetscale_postgres_branch_role.runtime.database_name
    postgres_migration_user     = planetscale_postgres_branch_role.migrations.username
    postgres_migration_password = planetscale_postgres_branch_role.migrations.password
  }
}
