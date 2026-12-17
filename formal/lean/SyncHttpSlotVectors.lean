import Tearleads.Sync.VectorsHttpSlots

/-- Prints the HTTP slot admission vector fixture to stdout. -/
def main : IO Unit :=
  IO.print Tearleads.Sync.Vectors.HttpSlots.fixture
