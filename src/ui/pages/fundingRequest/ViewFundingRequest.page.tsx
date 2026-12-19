import React, { useEffect, useState } from "react";
import { Alert, Anchor, Container, Loader } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertCircle, IconArrowLeft } from "@tabler/icons-react";
import { Link, useLocation, useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import { AuthGuard, getCoreOrgRoles } from "@ui/components/AuthGuard";
import { AppRoles } from "@common/roles";
import { useApi } from "@ui/util/api";
import {
  FundingRequestDetail,
  FundingRequestEdit,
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

const FundingRequestView: React.FC<{
  request: FundingRequestDetail;
  history: FundingRequestHistoryResponse;
  onEdit: (payload: FundingRequestEdit) => Promise<void>;
}> = ({ request, history, onEdit }) => {
  const [leadOrgs, setLeadOrgs] = useState<string[]>([]);
  useEffect(() => {
    getCoreOrgRoles()
      .then((orgRoles) =>
        setLeadOrgs(
          (orgRoles ?? []).filter((x) => x.role === "LEAD").map((x) => x.org),
        ),
      )
      .catch(() => setLeadOrgs([]));
  }, []);
  return (
    <FundingRequestDetails
      request={request}
      history={history}
      onEdit={leadOrgs.includes(request.orgId) ? onEdit : undefined}
    />
  );
};

export const ViewFundingRequestPage: React.FC = () => {
  const { requestId } = useParams<{ requestId: string }>();
  const justCreated = !!(useLocation().state as { justCreated?: boolean })
    ?.justCreated;
  const api = useApi("core");
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const baseUrl = (id: string) =>
    `/api/v1/fundingRequests/${encodeURIComponent(id)}`;
  const load = (id: string) =>
    Promise.all([
      api.get<FundingRequestDetail>(baseUrl(id)),
      api.get<FundingRequestHistoryResponse>(`${baseUrl(id)}/history`),
    ]);

  useEffect(() => {
    if (!requestId) {
      return;
    }
    let cancelled = false;
    setState({ kind: "loading" });
    const isNotFound = (e: unknown) =>
      isAxiosError(e) && e.response?.status === 404;
    load(requestId)
      .catch(async (e) => {
        if (!justCreated || !isNotFound(e)) {
          throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return load(requestId);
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

  const editFundingRequest = async (payload: FundingRequestEdit) => {
    if (!requestId) {
      return;
    }
    await api.patch(baseUrl(requestId), payload);
    try {
      const [requestResponse, historyResponse] = await load(requestId);
      setState({
        kind: "loaded",
        request: requestResponse.data,
        history: historyResponse.data,
      });
    } catch {
      notifications.show({
        title: "Could not refresh funding request",
        message: "Reload the page to see the latest version.",
        color: "red",
      });
    }
  };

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
          <FundingRequestView
            request={state.request}
            history={state.history}
            onEdit={editFundingRequest}
          />
        )}
      </Container>
    </AuthGuard>
  );
};
