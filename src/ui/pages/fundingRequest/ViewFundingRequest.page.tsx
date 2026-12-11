import React, { useEffect, useState } from "react";
import { Alert, Anchor, Container, Loader } from "@mantine/core";
import { IconAlertCircle, IconArrowLeft } from "@tabler/icons-react";
import { Link, useLocation, useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import { AuthGuard } from "@ui/components/AuthGuard";
import { AppRoles } from "@common/roles";
import { useApi } from "@ui/util/api";
import {
  FundingRequestDetail,
  FundingRequestHistoryResponse,
} from "@common/types/fundingRequest";
import FundingRequestDetails from "./FundingRequestDetails";

type LoadState =
  | { kind: "loading" }
  | { kind: "notFound" }
  | { kind: "error" }
  | {
      kind: "loaded";
      request: FundingRequestDetail;
      history: FundingRequestHistoryResponse;
    };

export const ViewFundingRequestPage: React.FC = () => {
  const { requestId } = useParams<{ requestId: string }>();
  const justCreated = !!(useLocation().state as { justCreated?: boolean })
    ?.justCreated;
  const api = useApi("core");
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  useEffect(() => {
    if (!requestId) {
      return;
    }
    let cancelled = false;
    setState({ kind: "loading" });
    const base = `/api/v1/fundingRequests/${encodeURIComponent(requestId)}`;
    const load = () =>
      Promise.all([
        api.get<FundingRequestDetail>(base),
        api.get<FundingRequestHistoryResponse>(`${base}/history`),
      ]);
    const isNotFound = (e: unknown) =>
      isAxiosError(e) && e.response?.status === 404;
    load()
      .catch(async (e) => {
        if (!justCreated || !isNotFound(e)) {
          throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return load();
      })
      .then(([requestResponse, historyResponse]) => {
        if (!cancelled) {
          setState({
            kind: "loaded",
            request: requestResponse.data,
            history: historyResponse.data,
          });
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setState({ kind: isNotFound(e) ? "notFound" : "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [requestId, justCreated]);

  return (
    <AuthGuard
      resourceDef={{
        service: "core",
        validRoles: [
          AppRoles.FUNDING_REQUEST_VIEW_ALL,
          AppRoles.AT_LEAST_ONE_ORG_MANAGER,
        ],
      }}
      showSidebar
    >
      <Container size="lg">
        <Anchor component={Link} to="/fundingRequests" size="sm" mb="md">
          <IconArrowLeft size={14} style={{ verticalAlign: "middle" }} /> All
          funding requests
        </Anchor>
        {state.kind === "loading" && <Loader mt="md" />}
        {state.kind === "notFound" && (
          <Alert
            mt="md"
            color="yellow"
            icon={<IconAlertCircle />}
            title="Funding request not found"
          >
            This funding request doesn't exist, or you don't have access to it.
          </Alert>
        )}
        {state.kind === "error" && (
          <Alert mt="md" color="red" icon={<IconAlertCircle />} title="Error">
            Could not load this funding request. Please try again later.
          </Alert>
        )}
        {state.kind === "loaded" && (
          <FundingRequestDetails
            request={state.request}
            history={state.history}
          />
        )}
      </Container>
    </AuthGuard>
  );
};
