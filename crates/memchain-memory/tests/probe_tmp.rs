use memchain_memory::*;
fn fact(id:&str,body:&str,created:i64)->Node{let mut n=Node::new(id,body);n.title=body.chars().take(24).collect();n.created=created;n.session_id="s".into();n}
#[test]
fn probe(){
 for body in [
  "青岚计划会议地点定在三号楼报告厅，预算是3000元，负责人是陈晓峰。",
  "青岚计划的会议地点定在报告厅，截止日期是下周五，预算是3000元。",
  "青岚计划预算定为3000元，负责人是陈晓峰，截止日期是下周五。",
  "会议地点定在三号楼报告厅，青岚计划的预算是3000元。",
  "青岚计划的预算定为3000元，会议地点定在报告厅，负责人是陈晓峰。",
  "预算暂定为2000元。","青岚计划的预算暂定为2000元，待确认。","青岚计划的预算草案定为2000元。","青岚计划预算草案是2000元。",
  "青岚计划的预算是1000元，会议地点定在报告厅。负责人是陈晓峰。",
 ] { println!("{body} => {:?}", doc_entry(&fact("x",body,1)).pairs); }
 // historical prev
 let nodes=vec![fact("v1","青岚计划的预算是1000元。",1000),fact("v2","青岚计划的预算改为2000元。",2000),fact("v3","青岚计划的预算改为3000元，以此为准。",3000)];
 for q in ["青岚计划预算上一版是多少","青岚计划预算上次是多少","青岚计划预算改之前是多少","青岚计划预算原来是多少","青岚计划预算最初是多少"]{
   let h=search_memory(q,5.0,&nodes,&[],&SearchOptions::default());
   println!("{q} => {:?}",h.iter().map(|x|(x.node.id.clone(),x.temporal.clone())).collect::<Vec<_>>());
 }
 // multi fact generic
 let nodes=vec![fact("both","青岚计划的预算是3000元，负责人是陈晓峰，团队确认记录。",1000),fact("newlead","青岚计划的负责人改为李娜。",2000)];
 for q in ["青岚计划团队确认记录","青岚计划预算是多少","青岚计划负责人是谁"]{
   let h=search_memory(q,5.0,&nodes,&[],&SearchOptions::default());
   println!("{q} => {:?}",h.iter().map(|x|(x.node.id.clone(),x.temporal.clone(),x.rank)).collect::<Vec<_>>());
 }
 // same ms marker hijack: node A budget update marker for 负责人 but budget plain old; node B budget plain new same ms later seq
 let nodes=vec![fact("a","青岚计划的预算是1000元，负责人改为陈晓峰。",1000),fact("b","青岚计划的预算是2000元。",1000)];
 let h=search_memory("青岚计划预算是多少",5.0,&nodes,&[],&SearchOptions::default());
 println!("hijack => {:?}",h.iter().map(|x|(x.node.id.clone(),x.temporal.clone())).collect::<Vec<_>>());
}
