import React, { useEffect, useState } from "react";
import { Alert, Anchor, Container, Loader } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertCircle, IconArrowLeft } from "@tabler/icons-react";
import { Link, useLocation, useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import {
  AuthGuard,
  getCoreOrgRoles,
  getUserRoles,
} from "@ui/components/AuthGuard";
import { AppRoles } from "@common/roles";
import { useApi } from "@ui/util/api";
import {
  FundingRequestDetail,
  FundingRequestEdit,
  FundingRequestHistoryResponse,
  FundingRequestStatusUpdate as StatusUpdatePayload,
} from "@common/types/fundingRequest";
import FundingRequestDetails from "./FundingRequestDetails";
import FundingRequestStatusUpdate from "./FundingRequestStatusUpdate";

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
  onUpdateStatus: (payload: StatusUpdatePayload) => Promise<void>;
  onWithdraw: (reason: string) => Promise<void>;
}> = ({ request, history, onEdit, onUpdateStatus, onWithdraw }) => {
  const [leadOrgs, setLeadOrgs] = useState<string[]>([]);
  const [isTreasurer, setIsTreasurer] = useState(false);
  useEffect(() => {
    getCoreOrgRoles()
      .then((orgRoles) =>
        setLeadOrgs(
          (orgRoles ?? []).filter((x) => x.role === "LEAD").map((x) => x.org),
        ),
      )
      .catch(() => setLeadOrgs([]));
    getUserRoles("core")
      .then((roles) =>
        setIsTreasurer((roles ?? []).includes(AppRoles.FUNDING_REQUEST_ADMIN)),
      )
      .catch(() => setIsTreasurer(false));
  }, []);
  const canEdit = isTreasurer || leadOrgs.includes(request.orgId);
  return (
    <FundingRequestDetails
      request={request}
      history={history}
      onEdit={canEdit ? onEdit : undefined}
      onWithdraw={leadOrgs.includes(request.orgId) ? onWithdraw : undefined}
      statusUpdate={
        isTreasurer ? (
          <FundingRequestStatusUpdate
            request={request}
            onUpdateStatus={onUpdateStatus}
          />
        ) : undefined
      }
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

  const reload = async (id: string) => {
    try {
      const [requestResponse, historyResponse] = await load(id);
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

  const updateFundingRequestStatus = async (payload: StatusUpdatePayload) => {
    if (!requestId) {
      return;
    }
    try {
      await api.post(`${baseUrl(requestId)}/status`, payload);
    } catch (e) {
      const message =
        (isAxiosError(e) && e.response?.data?.message) ||
        "Please try again or contact support.";
      notifications.show({
        title: "Could not update status",
        message,
        color: "red",
      });
      throw e;
    }
    notifications.show({
      title: "Status updated",
      message: "The requester will get an email about this change.",
      color: "green",
    });
    await reload(requestId);
  };

  const withdrawFundingRequest = async (reason: string) => {
    if (!requestId) {
      return;
    }
    try {
      await api.post(`${baseUrl(requestId)}/withdraw`, { reason });
    } catch (e) {
      const message =
        (isAxiosError(e) && e.response?.data?.message) ||
        "Please try again or contact support.";
      notifications.show({
        title: "Could not withdraw funding request",
        message,
        color: "red",
      });
      throw e;
    }
    notifications.show({
      title: "Funding request withdrawn",
      message: "The treasurer has been notified.",
      color: "green",
    });
    await reload(requestId);
  };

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
          AppRoles.FUNDING_REQUEST_ADMIN,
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
            onUpdateStatus={updateFundingRequestStatus}
            onWithdraw={withdrawFundingRequest}
          />
        )}
      </Container>
    </AuthGuard>
  );
};
