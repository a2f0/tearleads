import Tearleads.Access.Vectors

/-- Prints the access-algebra vector fixture to standard output. -/
def main : IO Unit :=
  IO.print Tearleads.Access.Vectors.fixture
