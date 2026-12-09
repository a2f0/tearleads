import Tearleads.Backup.Vectors

/-- Prints the backup-anchor and canonical-ordering vector fixture to stdout. -/
def main : IO Unit :=
  IO.print Tearleads.Backup.Vectors.fixture
