import { MINI_APP_VIRTUAL_SIDEBAR_ROW_HEIGHT } from "../../../components/mini-app/virtual/MiniAppVirtual";

export const EXPLORER_SIDEBAR_ROW_HEIGHT = MINI_APP_VIRTUAL_SIDEBAR_ROW_HEIGHT;
export {
  buildContainerTree as buildExplorerTree,
  type ContainerTreeEntry as ExplorerTreeEntry,
} from "../../shared/containers/containerTreeModel";
