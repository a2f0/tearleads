import Tearleads.Sync.Vectors

/-- Prints the sync create-adoption and system-slot fold vector fixture to stdout. -/
def main : IO Unit :=
  IO.print Tearleads.Sync.Vectors.fixture
