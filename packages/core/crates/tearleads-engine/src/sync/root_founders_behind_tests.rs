//! Policies that the server answers from a replica that is behind.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;

use crate::admin::policy_mutations::{
    OrgDirectorySuccessorInput, build_organization_directory_successor_policy,
};
use crate::admin::policy_types::OrganizationAuthorityDescriptor;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{NOW_ISO, RosterUser};
use crate::test_support::TestRng;

use super::{
    ADMIN_GRP, CLUB, Device, MEMBER_GRP, ORG_ID, OTHER_ORG, Policies, Server, WORK, founded_by,
    init_group, read_folders,
};

struct Behind<'a> {
    server: Server<'a>,
    /// What the replica has by path, and how many requests it still answers.
    replica: BTreeMap<String, (Value, usize)>,
}

impl HttpPort for Behind<'_> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let mut replica = self.replica.iter_mut();
        let Some((path, (older, left))) =
            replica.find(|(path, (_, left))| *left > 0 && request.url.contains(path.as_str()))
        else {
            return self.server.send(request);
        };
        *left -= 1;
        let path = path.clone();
        let policies = &mut self.server.roster.policies;
        let newer = policies.insert(path.clone(), older.clone()).unwrap();
        let answer = self.server.send(request);
        let _ = self.server.roster.policies.insert(path, newer);
        answer
    }
}

impl Device {
    /// Carol has made Alice an admin of `organization_id`. This device has verified that
    /// state, but not who founded the organization. Returns the older answer.
    fn change_policy(&mut self, organization_id: &str) -> (String, Value) {
        let path = format!("/principals/organization/{organization_id}/policy");
        let older = self.server.policies[&path].clone();
        let carol = &self.people[1];
        let rng = &mut TestRng(92);
        let [admins, members] =
            [ADMIN_GRP, MEMBER_GRP].map(|id| init_group(rng, &carol.root_signer(), id, carol));
        let first = founded_by(carol, organization_id, [&admins.head, &members.head]);
        let after = [carol, &self.people[0]];
        let next = build_organization_directory_successor_policy(
            &mut TestRng(95),
            &carol.root_signer(),
            &OrgDirectorySuccessorInput {
                current: &snapshot_from_output(
                    &first,
                    vec![carol.projection("admin")],
                    Vec::new(),
                ),
                next_descriptor: &OrganizationAuthorityDescriptor {
                    organization_id: organization_id.to_owned(),
                    admin_group_id: ADMIN_GRP.to_owned(),
                    member_group_id: MEMBER_GRP.to_owned(),
                    group_heads: vec![admins.head.clone(), members.head.clone()],
                },
                admin_projection: &after.map(|it| it.projection("admin")),
                admin_targets: &after.map(RosterUser::target),
                signer_encryption_secret_key: None,
                signed_at: NOW_ISO,
            },
        )
        .unwrap();
        self.server
            .register_policy("organization", organization_id, &[&first, &next]);
        let _ = advance_principal_policy_checkpoint(
            &mut self.db,
            "organization",
            organization_id,
            organization_id,
            2,
            &next.head.state_hash,
            NOW_ISO,
        )
        .unwrap();
        (path, older)
    }
}

/// Each organization may be asked again, however often another one was.
#[test]
fn an_organization_that_stays_behind_refuses_no_folder_of_the_next() {
    let mut device = Device::new("founder-behind");
    let replica = [(ORG_ID, usize::MAX), (OTHER_ORG, 2)].map(|(organization_id, answers)| {
        let (path, older) = device.change_policy(organization_id);
        (path, (older, answers))
    });
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let club = device.root_by(&device.carol, OTHER_ORG, CLUB);
    let folders = [&club, &work];
    let mut http = Behind {
        server: Server {
            roster: &mut device.server,
            folders: &folders,
            policies: Policies::Served,
            asked: &mut device.asked,
            writes: Vec::new(),
        },
        replica: BTreeMap::from(replica),
    };
    let read = read_folders(&mut device.lane, &mut device.db, &mut http, &folders);
    let asked = [ORG_ID, OTHER_ORG].map(|id| device.asked.iter().filter(|it| it.contains(id)).count());
    assert!(read.is_ok(), "{read:?} after {asked:?} requests");
    assert_eq!(asked, [3, 3]);
    assert!(device.knows(OTHER_ORG, CLUB) && !device.knows(ORG_ID, WORK));
}
